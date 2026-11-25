import React from "react"
import {Linking, Text, View} from "react-native"
import {Card, Gap, NavBack, Note, Page} from "../../components/primitives"
import {hub, hubType} from "../../theme"
import {useNav} from "../context"

const c = hub.color
export const SUPPORT_EMAIL = "support@aios.dev"

/** 帮助: the few things people actually get stuck on, each answered in a breath. */
export const HELP_ITEMS: {q: string; a: string}[] = [
  {
    q: "怎么配对眼镜？",
    a: "打开眼镜的电源，回到首页，点顶上的设备卡片里的「连接眼镜」。手机会自己找附近的眼镜，找到后点一下就配上了。第一次配对手机会问你要蓝牙和附近设备的权限，都要允许。",
  },
  {
    q: "眼镜上听不到声音？",
    a: "先看手机上眼镜是不是「已连接」。连着的话，把眼镜的音量调大，再看手机是不是静音了。还是没有，就在 Experience 页面把它停下再打开一次。",
  },
  {
    q: "眼镜老是断开？",
    a: "眼镜离手机别超过十米，中间尽量别隔墙。手机的省电模式会把蓝牙掐掉，把 AIOS 加进省电白名单。电量低于 10% 时眼镜会主动断开，先充电。",
  },
  {
    q: "怎么卸载一个 Experience 或 App？",
    a: "Experience：在它的页面拉到最底下，点「卸载」。给它的授权会一起收回，它记下的资料也会删掉。\nApp：随 AIOS 一起装的删不掉；自己装的第三方 App 在 Apps 里长按它，选「卸载」。",
  },
  {
    q: "怎么退出登录？换手机怎么办？",
    a: "账号页最下面有「退出登录」。你的产出存在账号里，换手机用同一个手机号登录就都回来。",
  },
  {
    q: "怎么联系我们？",
    a: `发邮件到 ${SUPPORT_EMAIL}，写清楚眼镜型号、手机型号和出问题的时间。关于页里有版本号，一起附上。`,
  },
]

export function Help() {
  const nav = useNav()
  return (
    <View style={{flex: 1}}>
      <NavBack label="账号" onPress={nav.back} />
      <Page>
        <Text accessibilityRole="header" style={[hubType.pageTitle, {paddingTop: 8, paddingBottom: 18, color: c.ink}]}>
          帮助
        </Text>
        {HELP_ITEMS.map((item, i) => (
          <View key={item.q} style={{marginTop: i ? 14 : 0}}>
            <Card radius={hub.radius.tile} style={{paddingVertical: 14, paddingHorizontal: 16}}>
              <Text accessibilityRole="header" style={[hubType.row, {fontWeight: "600", color: c.ink}]}>
                {item.q}
              </Text>
              <Text style={[hubType.body, {marginTop: 8, color: c.sec}]}>{item.a}</Text>
            </Card>
          </View>
        ))}
        <Gap h={18} />
        <Note style={{paddingHorizontal: 4}}>
          还没解决？{" "}
          <Text style={{color: c.accent}} onPress={() => void Linking.openURL(`mailto:${SUPPORT_EMAIL}`).catch(() => {})}>
            写信给我们
          </Text>
        </Note>
      </Page>
    </View>
  )
}
