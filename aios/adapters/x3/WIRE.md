# X3 Bridge v1 接缝（实现中，未真机验收）

范围：手机 Host 控制 X3 原生 I/O；不迁移应用宿主，不修改 Meta 适配器。测试探针的无认证回显协议不得承载本协议。

## 传输与身份

- BLE service `91d36f70-f5a1-4b09-a4d5-a13a0a0e0310`；手机写入特征 `...0311`；眼镜 notify 特征 `...0312`，CCCD 标准 UUID。与探针 UUID 不同。
- 正式特征要求 Android 加密且 MITM 保护；眼镜仅允许其用户界面明确确认绑定的已 bond 手机。未知连接不得采集或输出。绑定窗口由眼镜用户操作打开，不由 BLE 消息打开。失联/解绑取消资源并清空未交付数据。
- X3 新版写入特征同时支持 Write Command；手机在发现该能力时使用它，操作成功仍以同一 session/id 的应用层 response 为准。旧版特征仅支持 Write Request 时保留兼容；升级后只刷新所选 X3 的旧能力缓存一次。此调整针对真机已出现的 ATT Write Response 缺失和 Android gatt_rsp_timeout，不放宽加密、绑定或应用授权。
- 手机根据已选 peripheral 连接，不静默选择扫描到的第一台设备；只在首次绑定流程请求系统 bond，连接不触发全局扫描/自动重绑。旧会话通知必须失效。
- 每条消息为 4 字节无符号大端 JSON UTF-8 长度，随后 JSON；允许跨 ATT 分片或一个通知含多条完整消息。长度范围1..262144字节；接收缓冲上限一条消息，非法长度/UTF-8/JSON直接关闭连接。控制请求编码后不得超过8192字节。
- 双向帧分别严格顺序发送，同一方向禁止交错分片。每次只提交一个原生write/notify，最多8条排队消息；过载拒绝，禁止无界队列。音频/大图片不能据此宣称性能可用，后续按真实吞吐选择媒体通道。

## 消息

所有字段 JSON：`v:1`，`session` 为手机每次连接生成的随机会话ID（1..128字符），`kind`。

- request：`{v,session,kind:"request",id,op,payload}`。id 为1..128字符，单会话不复用。op 为小写字母数字及点/下划线，最长64。payload 是 JSON object。
- response：`{v,session,kind:"response",id,ok:true,value}` 或 `{v,session,kind:"response",id,ok:false,error:{code}}`。code 非敏感稳定错误标识，最长64，不发原生异常/账号信息。
- event：`{v,session,kind:"event",sequence,name,payload}`。sequence从1严格递增，payload为object；旧序号/旧session不交付。
- cancel：`{v,session,kind:"cancel",id}`。撤销对应请求/媒体资源；迟到结果不可恢复任务。断连关闭所有资源。取消不能等待原请求响应。

第一条请求 `hello`，payload `{protocol:1}`；眼镜在验证已绑定且加密连接后记录session，并返回 `{protocol:1,device:{id,name},capabilities:{...}}`。重复hello不同session必须断开旧会话再建立，不能接管旧任务。能力仅声明实际已接通路径；未实现为false。

初始操作：`snapshot`，`photo.capture`（请求640×480候选，返回`{mime:"image/jpeg",base64,width,height,capturedElapsedNs}`），`display.text`（`{text}`，最多4000字符），`display.clear`。照片返回不含可访问另一应用私有文件的URI；手机校验大小/格式后交现有MediaStore。音频流、正式Mentra场景与并发采集后续增量接线，不用文字接口冒充切片3完成。

## 等待与失败

手机握手与请求各有截止时间。握手失败关闭未就绪连接；已建立连接上的请求或写入超时只结束本次等待，不自动断开整条链路。每会话至多8个pending请求。写操作串行但等响应不占写锁，cancel可在当前ATT分片完成后发送。队列等待计入调用截止时间，未开始发送的过期帧跳过；已开始的帧保留原生回调所有权并完成余下分片，迟到结果不交付给已取消调用。原生回调永久不返回时，后续写入仍会等待或超时，不假装底层已恢复；用户可显式重连。实际原生断连、写入失败或协议破帧仍关闭连接。后台无全量扫描或自动无限重连。

计时使用各自单调时钟，session/id关联；未校时不相减。当前参数是实现上限，不是已达到的实时指标。用户离开期间不启动拍照/录音，设备媒体验收留待用户返回。

## 文本 SceneFrame 与输入增量（代码已接线，未真机验收）

`display.scene` 的 payload 直接复用 Mentra `SceneFrame`：`{appId,view:"main",sceneEpoch,replay?,elements,removed}`。手机将源 sceneEpoch 映射为本次连接内单调递增的交付 epoch；不能把 app 重启后归零的源 epoch 直接发给眼镜。仅支持 main；dashboard、image、rect、非零 border/radius 明确拒绝。elements 是完整当前帧，不是增量列表；change/contentHash 保留校验但不用于跳过绘制，移除和空 elements 均按完整重绘处理。

最多 8 个文本元素、8 个 removed id、总计 4000 UTF-16 字符，整个请求仍限 8192 UTF-8 字节。appId/id/contentHash 至多128字符；box 的 x/y/w/h 必须为整数、正宽高且完整位于640×480。支持 host 已处理的 breakMode/overflow 元数据，眼镜不再换行或补省略号，按预换行文本裁切。错误为 invalid_scene、unsupported_scene、scene_too_large 或 stale_scene，不改变现有画面。每连接最多64个(appId,view) epoch记录；切换/清空后同或更旧epoch不可重新激活，重连重置记录；该限制不是跨连接持久授权。

实际 drawable 是每眼逻辑640×480；Android View 左右各占半宽，分别按 `min(半宽/640,高度/480)` 等比居中，黑底完整重绘。无 density/fontScale 换算。字体 Android sans-serif NORMAL 32px，行距40px，首基线为 box.y−FontMetrics.top，每元素按 box clip。`snapshot/hello.value.display` 提供 `{profileId:"aios-x3-text-v1",width:640,height:480,fontSizePx:32,lineHeightPx:40,fontFamily:"sans-serif",maxTextElements:8,fontMetrics:{top,ascent,descent,bottom,latinAdvancePx,cjkAdvancePx,glyphWidths,hiraganaAdvancePx,katakanaAdvancePx,koreanAdvancePx,cyrillicAdvancePx}}`。glyphWidths 为 ASCII U+20..7E 实际字符键到 Paint.measureText 的宽度；latinAdvancePx 是其最大值，其余代表字为中/あ/ア/한/Ж。度量来自设备字体，代表字并非全字形校准，仍需真机排版验收。

当前认证会话、有非空已提交场景时发送 `event.name:"input"`，payload 为 `{type:"tap"|"swipe",direction?:"forward"|"backward",appId,view,sceneEpoch,capturedElapsedMs:string}`。外层 sequence 从1递增。时间是眼镜 elapsedRealtime 十进制字符串，不与手机直接相减。手机必须再次匹配会话、交付epoch与当前app focus；不得仅凭appId转发。触摸短点为tap，横向位移至少60 Android触摸坐标单位且小于1秒为swipe，正dx候选映射forward、负dx映射backward，物理方向尚未验收。用户长按解绑、配对输入和解绑确认窗口内输入均不发给miniapp；未知手机无输入事件。

`displayScene/input=true` 声明上述实现路径存在，不代表官方 Mercury SDK集成、完整场景类型或真机验收。输入与媒体共享有界通知队列，因此大图可能拖慢输入；暂无连续媒体实时性承诺。

输入事件从眼镜入队起仅保留1000ms；首片未发送可丢弃过期整帧，发送过部分则超时断连，避免破帧。输入通知watchdog受剩余寿命约束；普通响应仍30秒。丢弃会造成event sequence跳号，要求严格递增而非连续。正常display.clear/空SceneFrame黑屏，不展示系统状态；断连/授权故障可展示本地状态。
