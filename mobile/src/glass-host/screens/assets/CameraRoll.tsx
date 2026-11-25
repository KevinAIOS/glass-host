import Video from "react-native-video"
import React, {useState} from "react"
import {Image, Modal, Pressable, Text, View} from "react-native"
import {SafeAreaView} from "react-native-safe-area-context"
import {Film} from "lucide-react-native"
import {CheckGlyph, Chips, EmptyState, NavBack, Page, Pill, Spinner, TextLink} from "../../components/primitives"
import {clock, dayLabel} from "../../data/format"
import {MEDIA_FILTERS, filterMedia, mediaCounts, mediaFilterFor, mediaSize, mediaSummary, useMedia, type MediaFilter, type MediaItem} from "../../data/media"
import {hubMedia, shareMedia} from "../../data/media-host"
import {hub, hubType, numeric} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color
const EMPTY_BODY = "拍照或让 Experience 保存照片后会出现在这里。手机和眼镜原厂相册不会同步到 AIOS。"
const ROLL_DESCRIPTION = "这里是 AIOS 拍下并明确保存到手机的照片和视频，保留到你删除。看图、持续感知的临时画面不会保留；Experience 的 Gallery 请到对应产出查看。"

/** 今天 14:20 · 1.4 MB */
export const mediaLine = (item: MediaItem, now = Date.now()) => `${dayLabel(item.takenAt, now)} ${clock(item.takenAt)} · ${mediaSize(item.bytes)}`

/**
 * AIOS 拍的照片：AIOS 通过眼镜拍下、存在手机上的照片和视频（legacy mediaStore）。
 * 点开看 · 分享 · 删除；多选后一起删或一起分享。没有导入，也不碰眼镜上的相册。
 */
export function CameraRoll(_props: {route: HubRoute}) {
  const h = useHub()
  const media = useMedia(hubMedia)
  const [filter, setFilter] = useState<MediaFilter>("all")
  const [selected, setSelected] = useState<Set<string> | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const selecting = selected !== null
  const shown = filterMedia(media.items, filter)
  const counts = mediaCounts(media.items)
  const open = media.items.find((i) => i.id === openId)
  const picked = media.items.filter((i) => selected?.has(i.id))
  const count = picked.length
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev ?? [])
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const run = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }
  const remove = (items: MediaItem[], done: () => void) =>
    run(async () => {
      if (await confirmDelete(h, items)) {
        try {
          await hubMedia.remove(items.map((i) => i.id))
          done()
        } catch {
          await h.overlay.alert({title: "没删掉", message: "文件可能已经不在了，重新打开这一页看看。", actions: [{label: "好", role: "strong"}]})
        }
      }
    })
  return (
    <View style={{flex: 1}} testID="camera-roll">
      {selecting ? (
        <View style={{paddingTop: 2, paddingBottom: 16, paddingHorizontal: hub.space.page, flexDirection: "row", alignItems: "center", minHeight: 28}}>
          <TextLink label="取消" color={c.sec} size={15} onPress={() => setSelected(null)} testID="roll-cancel" />
          <Text style={[hubType.row, numeric, {flex: 1, textAlign: "center", fontWeight: "600", color: c.ink}]}>已选 {count} 项</Text>
          <TextLink
            label="全选"
            color={c.sec}
            size={15}
            testID="roll-all"
            onPress={() => setSelected(count === shown.length ? new Set() : new Set(shown.map((i) => i.id)))}
          />
        </View>
      ) : (
        <NavBack
          label="Assets"
          onPress={h.nav.back}
          right={shown.length ? <TextLink label="选择" color={c.sec} size={15} onPress={() => setSelected(new Set())} testID="roll-select" /> : undefined}
        />
      )}
      <View style={{paddingHorizontal: hub.space.page, paddingBottom: 14}}>
        <Text accessibilityRole="header" style={{fontSize: 26, fontWeight: "600", letterSpacing: -0.78, lineHeight: 32, color: c.ink}}>
          AIOS 拍的照片
        </Text>
        <Text testID="roll-summary" style={[hubType.meta, numeric, {marginTop: 4, color: c.weak}]}>
          {media.status === "loading" ? "正在读取" : mediaSummary(media.items)}
        </Text>
      </View>
      {counts.all > 0 && (
        <View style={{paddingBottom: 14}}>
          <Chips items={MEDIA_FILTERS.map((f) => f.label)} active={MEDIA_FILTERS.find((f) => f.id === filter)!.label} onChange={(label) => setFilter(mediaFilterFor(label))} />
        </View>
      )}
      <Page testID="roll-body">
        <Text testID="roll-scope" style={{paddingBottom: 16, fontSize: 12, lineHeight: 19, color: c.weak}}>{ROLL_DESCRIPTION}</Text>
        {media.status === "error" && (
          <EmptyState title="读不到相册" body="重新打开这一页试试。" action="再读一次" onAction={() => void hubMedia.refresh()} />
        )}
        {media.status === "ready" && !counts.all && <EmptyState title="还没有 AIOS 拍的" body={EMPTY_BODY} />}
        {media.status === "ready" && counts.all > 0 && !shown.length && (
          <EmptyState title={filter === "video" ? "还没有视频" : "还没有照片"} body="换个筛选看看。" />
        )}
        {media.status === "loading" && !media.items.length && (
          <View style={{paddingVertical: 60, alignItems: "center"}}>
            <Spinner />
          </View>
        )}
        <Grid items={shown} selected={selected} onPress={(id) => (selecting ? toggle(id) : setOpenId(id))} />
        {counts.all > 0 && (
          <Text style={{paddingTop: 14, paddingHorizontal: 4, fontSize: 12, lineHeight: 19, color: c.weak}}>
            删除只从手机上删，不影响眼镜原厂相册。
          </Text>
        )}
      </Page>
      {selecting && (
        <View
          style={{
            flexDirection: "row",
            gap: 10,
            paddingTop: 14,
            paddingBottom: 14,
            paddingHorizontal: hub.space.page,
            borderTopWidth: hub.size.hairline,
            borderTopColor: c.line,
            backgroundColor: c.tabBar,
          }}>
          <Pill
            testID="roll-delete"
            label={count ? `删除 · ${count} 项` : "删除"}
            variant="danger"
            size="md"
            grow
            disabled={!count}
            busy={busy}
            onPress={() => void remove(picked, () => setSelected(null))}
          />
          <Pill testID="roll-share" label="分享" variant="fill" size="md" disabled={!count} busy={busy} onPress={() => void run(async () => void (await shareMedia(picked)))} />
        </View>
      )}
      <Modal visible={!!open} animationType="slide" onRequestClose={() => setOpenId(null)}>
        <SafeAreaView style={{flex: 1, backgroundColor: c.bg}}>
          {open && (
            <View style={{flex: 1}} testID="media-detail">
              <NavBack label="AIOS 拍的照片" onPress={() => setOpenId(null)} />
              <View style={{flex: 1, marginHorizontal: hub.space.page, borderRadius: hub.radius.tile, overflow: "hidden", backgroundColor: open.kind === "video" ? "#000" : c.fill2}}>
                {open.kind === "video" ? (
                  <Video source={{uri: open.uri}} controls paused style={{flex: 1}} />
                ) : (
                  <Image source={{uri: open.uri}} accessibilityLabel="眼镜拍的照片" style={{flex: 1}} resizeMode="contain" />
                )}
              </View>
              <Text style={[hubType.meta, numeric, {paddingHorizontal: hub.space.page, paddingTop: 12, color: c.weak}]}>{mediaLine(open)}</Text>
              <View style={{flexDirection: "row", gap: 10, paddingTop: 14, paddingBottom: 14, paddingHorizontal: hub.space.page}}>
                <Pill testID="media-delete" label="删除" variant="danger" size="md" grow busy={busy} onPress={() => void remove([open], () => setOpenId(null))} />
                <Pill testID="media-share" label="分享" variant="fill" size="md" grow busy={busy} onPress={() => void run(async () => void (await shareMedia([open])))} />
              </View>
            </View>
          )}
        </SafeAreaView>
      </Modal>
    </View>
  )
}

async function confirmDelete(h: Hub, items: MediaItem[]) {
  const videos = items.filter((i) => i.kind === "video").length
  const what = items.length === 1 ? (videos ? "这段视频" : "这张照片") : `这 ${items.length} 项`
  const value = await h.overlay.alert({
    title: `删除${what}？`,
    message: "会从手机上删掉，找不回来。眼镜上不受影响。",
    actions: [
      {label: "取消", role: "cancel", value: "cancel"},
      {label: "删除", role: "danger", value: "delete"},
    ],
  })
  return value === "delete"
}

/** 3 columns, gap 6, radius 10. Real thumbnails; videos show the film glyph like the legacy gallery. */
function Grid({items, selected, onPress}: {items: MediaItem[]; selected: Set<string> | null; onPress(id: string): void}) {
  const [w, setW] = useState(0)
  const side = w ? (w - 12) / 3 : 0
  return (
    <View onLayout={(e) => setW(e.nativeEvent.layout.width)} style={{flexDirection: "row", flexWrap: "wrap", gap: 6}}>
      {!!side &&
        items.map((item) => {
          const on = !!selected?.has(item.id)
          return (
            <Pressable
              key={item.id}
              testID={`media-${item.id}`}
              accessibilityRole={selected ? "checkbox" : "button"}
              accessibilityState={selected ? {checked: on} : undefined}
              accessibilityLabel={item.kind === "video" ? "视频" : "照片"}
              onPress={() => onPress(item.id)}
              style={{width: side, height: side, borderRadius: 10, overflow: "hidden", backgroundColor: c.fill2}}>
              {item.kind === "video" ? (
                <View style={{flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: c.avatar, opacity: on ? 0.72 : 1}}>
                  <Film color={c.white} size={28} strokeWidth={1.4} />
                  <Text style={{color: c.white, fontSize: 11, marginTop: 6}}>视频</Text>
                </View>
              ) : (
                <Image source={{uri: item.uri}} style={{flex: 1, opacity: on ? 0.72 : 1}} resizeMode="cover" />
              )}
              {on && (
                <View
                  style={{
                    position: "absolute",
                    right: 6,
                    bottom: 6,
                    width: 20,
                    height: 20,
                    borderRadius: 10,
                    backgroundColor: c.accent,
                    alignItems: "center",
                    justifyContent: "center",
                  }}>
                  <CheckGlyph />
                </View>
              )}
            </Pressable>
          )
        })}
    </View>
  )
}
