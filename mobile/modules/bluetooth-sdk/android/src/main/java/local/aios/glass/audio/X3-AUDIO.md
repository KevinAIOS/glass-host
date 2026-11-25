# X3 HFP 接线范围与验收边界

本任务沿用 SelectedBluetoothAudio → D21VoiceCapture / DeviceManager PCM → 原事件链，以及 D21VoicePlayback / SelectedBluetoothPlayer → 既有播放器。没有新增媒体服务器/上传通道，也没有修改 Meta 默认地址选择、DAT wear 策略或双参配置 API。

## API 与身份

- `setSelectedBluetoothAudio(enabled,name)` 保持原双参；它会退出旧X3严格模式。
- `setSelectedX3BluetoothAudio(enabled,address,name)` 是新显式入口。启用必须API31+与合法非全零经典蓝牙地址，地址不从BLE ID猜测。配置不是路由验收；只有首个实际正确PCM才会置 verified。
- `getBondedBluetoothAudioPeers()` 只读枚举已bond设备的name/address/HFP与A2DP连接状态，各profile代理等待最多3秒。选择由Host UI明确完成。
- `getSelectedBluetoothAudio()` 新增targetAddress、strictTarget、generation、routeIdentityVerified、actualInput/OutputAddress及Id。generation每次X3捕获尝试递增，含断线后的自动重试；旧captureGeneration仍描述原捕获生命周期。输出identity表示当前已验证的通信输出路由，真正AudioTrack/MediaPlayer输出仍须经过已有播放器actual-route验证。
- X3 `mic_pcm` 在采集源携带audioTargetAddress/audioGeneration，经DeviceManager、Bridge和MicPcmEvent保留。旧Meta事件不添加这些字段。speaking_status没有可信来源代号，本轮不伪造；Host拒绝X3旧speaking_status，原D21 voice状态照常。
- runtime_voice的用户输入事件同样携带audioTargetAddress/audioGeneration，源于不可变D21AudioOrigin：采集lease → PCM chunk → utterance onset。cloud final闭包显式保留该origin，不读回调执行时的当前路由。Meta null origin保留旧payload。

## 严格模式

每次X3捕获都要求目标bonded且是唯一connected HEADSET。多个HEADSET报`X3_TARGET_NOT_UNIQUE_BONDED_CONNECTED_HFP`，用户需只保留当前X3的通话连接；代码不自动断连、忘记或改配其他设备。SCO地址为空/00:00/全零时，结合唯一明确HFP目标、选定通信输出ID、方向对应的SCO输入ID和实际routedDevice ID/type来关联，不能仅凭唯一SCO或名称认定身份。实际HFP音频连接和通信设备也必须匹配。

X3不接收Meta DAT wear变化，不执行Meta的wear/cooldown/fallback分支。不允许手机麦克风、扬声器或A2DP降级。严格播放要求已验证SCO捕获lease持续存在；独立无捕获lease的播放当前拒绝，Host不能为播放先关掉SCO收音。配置切换同步使verified失效并取消当前播放器；捕获失败finally取消utterance、清队列、释放AudioRecord/GATT无关的HFP代理和通信路由、停止严格播放。

PCM source origin改变时，D21调用原reset清ASR/KWS、pre-roll、endpoint、shadow及utterance状态，清音量累计；Silero没有公开reset，后续真实source切换会重建VAD以清其循环状态。正常同代PCM和Meta null→null不触发这项重建。SCO关闭调用cancelUtterance，推进cloudGeneration并cancelAll；未dispatch cloud结果有原谓词守卫，已dispatch但在RN队列迟到的结果依靠原始audioGeneration由Host拒绝。

## 谁等待与预算

用户收音等待现有capture IO协程里的HFP代理（最多3秒）、SCO建立（4.5秒）、输入路由出现（已有4秒）和实际AudioRecord校验（已有8秒）。这些是分阶段失败上限，不能当作小于2.5秒成功指标。原有故障重试仍仅在required/enabled时以约3秒间隔运行；没有增加后台扫描。

HFP身份Binder查询至多每100ms执行一次，缓存有效期300ms。查询在既有capture IO协程，可能延迟这条PCM链；每块还校验实际routedDevice和通信路由。播放检查不执行HFP代理查询，但仍调用既有音频路由读取；配置切换立即使缓存失效。300ms只是缓存上限，Android Binder阻塞/回调调度不由应用硬中断，不能声称已经实测声学停音时限。VAD重建只发生在source换代，可能增加首次识别等待；尚未测其耗时。BLE照片不进入此PCM队列，但共享手机和无线资源的竞争仍待实测。

## 当前证据

用户已确认隔离probe的2.5秒录音与短音成功，相关真实报告在aios/evidence/x3/hfp-route-*.json。该证据证明有限HFP双向路径，不证明正式VoiceEngine、全双工回声、模型对话或Meta延迟不退化。当前native模块离线Kotlin编译及策略/typed PCM/origin纯单测是代码证据；同机断连重试、跨代RN迟到事件、打断、长时间收音、播放和BLE照片并发仍需真机验收。没有新增付费调用或设备操作。
