import React from "react"
import {Text, View} from "react-native"
import {Card, Gap, NavBack, Note, Page} from "../../components/primitives"
import {hub, hubType} from "../../theme"
import {useNav} from "../context"
import {SUPPORT_EMAIL} from "./Help"

const c = hub.color
export const PRIVACY_POLICY_UPDATED = "2026 年 9 月 26 日"

/** 隐私政策: what is collected, where it goes, how to take it back. Plain words, no legalese. */
export const PRIVACY_SECTIONS: {title: string; body: string}[] = [
  {
    title: "我们收集什么",
    body:
      "• 声音：你打开一个用麦克风的 Experience 或 App 时，眼镜和手机录到的声音会送去转成文字。不用的时候不录。\n" +
      "• 照片和视频：你用眼镜拍的，以及 Experience 替你拍的。\n" +
      "• 手机号：只用来登录和认出你是谁。不发短信广告。\n" +
      "• 眼镜状态：电量、有没有连上、有没有摄像头，用来在首页显示，以及决定什么时候可以打断你。\n" +
      "• 位置、日历、通知：只有你给了某个 Experience 或 App 这项授权，它才拿得到；给谁了在「隐私」页看得见。",
  },
  {
    title: "放在哪",
    body:
      "声音先到你的手机，转成文字后送到 AIOS 的后端处理；原始录音不留在后端。\n" +
      "照片和视频存在你的手机里；只有你选了分享，才会离开手机。\n" +
      "Experience 替你做出来的东西（纪要、清单、图库）和你给出的授权，存在你的账号里，用同一个手机号在别的手机上登录也看得到。",
  },
  {
    title: "给谁看",
    body:
      "不卖给任何人。开发者只有在你在 Experience 页面点了「分享给开发者」之后，才拿得到那一个 Experience 的产出。\n" +
      "转文字和理解内容用到的模型服务，只拿到当次需要处理的内容，不拿你的账号。",
  },
  {
    title: "怎么删",
    body:
      "• 收回一项授权：账号 → 隐私，点那一行的「收回」。\n" +
      "• 删一份产出：在 Assets 里长按它，选「删除」。\n" +
      "• 卸载一个 Experience：它的授权和它记下的资料一起删掉。\n" +
      "• 退出登录：手机上的登录状态清掉，眼镜断开。\n" +
      "• 卸载 AIOS：手机里的照片、录音、授权全部清掉。账号里的产出想一并删，发邮件告诉我们。",
  },
  {
    title: "联系我们",
    body: `有任何关于你数据的问题，写信到 ${SUPPORT_EMAIL}，我们会在 7 个工作日内回复。`,
  },
]

export function PrivacyPolicy() {
  const nav = useNav()
  return (
    <View style={{flex: 1}}>
      <NavBack label="返回" onPress={nav.back} />
      <Page>
        <Text accessibilityRole="header" style={[hubType.pageTitle, {paddingTop: 8, color: c.ink}]}>
          隐私政策
        </Text>
        <Text style={[hubType.meta, {paddingTop: 6, paddingBottom: 18, color: c.weak}]}>更新于 {PRIVACY_POLICY_UPDATED}</Text>
        {PRIVACY_SECTIONS.map((section, i) => (
          <View key={section.title} style={{marginTop: i ? 14 : 0}}>
            <Card radius={hub.radius.tile} style={{paddingVertical: 14, paddingHorizontal: 16}}>
              <Text accessibilityRole="header" style={[hubType.row, {fontWeight: "600", color: c.ink}]}>
                {section.title}
              </Text>
              <Text style={[hubType.body, {marginTop: 8, color: c.sec}]}>{section.body}</Text>
            </Card>
          </View>
        ))}
        <Gap h={18} />
        <Note style={{paddingHorizontal: 4}}>这一页说的是手机 App 和 AIOS 后端。眼镜本身不联网，不存你的任何东西。</Note>
      </Page>
    </View>
  )
}
