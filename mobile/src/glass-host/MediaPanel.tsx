import Video from "react-native-video"
import React, {useEffect, useRef, useState} from "react"
import {Alert, Image, Modal, Pressable, ScrollView, Text, View} from "react-native"
import {SafeAreaView} from "react-native-safe-area-context"
import {ArrowLeft, Film, Image as ImageIcon} from "lucide-react-native"
import {getLocales} from "expo-localization"
import type {Event} from "../../../aios/packages/glass-contract/src/index.js"
import type {OutboxJob} from "../../../aios/platform/media-store"
import {mediaStore} from "./media-native"
import {Action, Body, Field, Footnote, Group, Heading, Row, usePalette} from "./ui"
const zh = getLocales()[0]?.languageCode === "zh"
const t = (cn: string, en: string) => (zh ? cn : en)
const labels = {
  pending: t("等待发送", "Pending"),
  sending: t("发送中", "Sending"),
  sent: t("已发送", "Sent"),
  failed: t("发送失败", "Failed"),
  cancelled: t("已取消", "Cancelled"),
  expired: t("已过期", "Expired"),
}
type Asset = Extract<Event, {name: "aios.gallery.assets"}>["payload"]["assets"][number]
export function MediaPanel({
  assets,
  onDeleted,
  managedAssets,
}: {
  assets: Asset[]
  onDeleted(id: string): void
  managedAssets?: readonly {id: string; uri: string}[]
}) {
  const p = usePalette()
  const [destination, setDestination] = useState("")
  const [jobs, setJobs] = useState<OutboxJob[]>([])
  const [error, setError] = useState("")
  const [working, setWorking] = useState(false)
  const lock = useRef(false)
  const [assetPage, setAssetPage] = useState(0),
    [jobPage, setJobPage] = useState(0)
  const [filter, setFilter] = useState<"all" | "photo" | "video">("all")
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [sending, setSending] = useState(false),
    [deliveries, setDeliveries] = useState(false)
  const [limits, setLimits] = useState<{ttl_ms: number; max_bytes: number} | null>(null)
  const selected = assets.find((asset) => asset.id === selectedId)
  const selectedManaged =
    !!selected &&
    (managedAssets === undefined ||
      managedAssets.some((asset) => asset.id === selected.id && asset.uri === selected.uri))
  const filtered = assets
    .filter(
      (a) =>
        filter === "all" || (filter === "video" ? a.mime_type.startsWith("video/") : a.mime_type.startsWith("image/")),
    )
    .slice()
    .reverse()
  // Bound native views on low-memory phones. Video is mounted only in the open
  // detail sheet, never once per tile in a scrolling gallery.
  const assetPageSize = 30,
    jobPageSize = 25
  const visibleAssetPage = Math.min(assetPage, Math.max(0, Math.ceil(filtered.length / assetPageSize) - 1))
  const visibleJobPage = Math.min(jobPage, Math.max(0, Math.ceil(jobs.length / jobPageSize) - 1))
  useEffect(() => {
    let active = true
    const refresh = () => {
      void Promise.all([mediaStore.jobs(), mediaStore.capacity()])
        .then(([j, capacity]) => {
          if (active) {
            setJobs(j)
            setLimits(capacity.limits)
          }
        })
        .catch(() => {
          if (active) setError(t("无法读取发送记录，请重新打开相册。", "Could not read deliveries. Reopen Gallery."))
        })
    }
    const remove = mediaStore.subscribe(refresh)
    refresh()
    return () => {
      active = false
      remove()
    }
  }, [])
  const run = async (fn: () => Promise<void>) => {
    if (lock.current) return
    lock.current = true
    setWorking(true)
    setError("")
    try {
      await fn()
    } catch {
      setError(
        t(
          "操作未完成。请检查文件是否仍存在、接收地址是否可用后重试。",
          "Could not complete the action. Check the file and receiver address, then retry.",
        ),
      )
    } finally {
      lock.current = false
      setWorking(false)
    }
  }
  const close = () => {
    setSelectedId(null)
    setSending(false)
    setError("")
  }
  const remove = (asset: Asset) =>
    Alert.alert(
      t("删除这个文件？", "Delete this file?"),
      t(
        "文件和它的待发送任务将从本机删除，无法恢复。",
        "The local file and pending deliveries will be removed. This cannot be undone.",
      ),
      [
        {text: t("取消", "Cancel"), style: "cancel"},
        {
          text: t("删除", "Delete"),
          style: "destructive",
          onPress: () => {
            void run(async () => {
              await mediaStore.remove(asset.id)
              onDeleted(asset.id)
              close()
            })
          },
        },
      ],
    )
  const pages = (scope: string, total: number, page: number, size: number, select: (n: number) => void) =>
    total > size && (
      <View style={{flexDirection: "row", gap: 12, alignItems: "center", justifyContent: "space-between"}}>
        <Action
          id={`page-${scope}-previous`}
          label={t("上一页", "Previous")}
          secondary
          disabled={page === 0}
          onPress={() => select(page - 1)}
        />
        <Body>
          {page + 1} / {Math.ceil(total / size)}
        </Body>
        <Action
          id={`page-${scope}-next`}
          label={t("下一页", "Next")}
          secondary
          disabled={(page + 1) * size >= total}
          onPress={() => select(page + 1)}
        />
      </View>
    )
  return (
    <View style={{gap: 12}}>
      <Body>
        {t("AIOS 拍摄并保存到本机的照片和录像。", "Photos and videos captured by AIOS and saved on this phone.")}
      </Body>
      <View
        style={{
          flexDirection: "row",
          backgroundColor: p.line,
          borderRadius: 10,
          padding: 3,
          gap: 3,
          marginVertical: 8,
        }}>
        {(["all", "photo", "video"] as const).map((value, i) => (
          <Pressable
            key={value}
            accessibilityRole="tab"
            accessibilityLabel={[t("全部", "All"), t("照片", "Photos"), t("视频", "Videos")][i]}
            accessibilityState={{selected: filter === value}}
            onPress={() => {
              setFilter(value)
              setAssetPage(0)
            }}
            style={{
              flex: 1,
              minHeight: 48,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: filter === value ? p.panel : "transparent",
            }}>
            <Text style={{fontSize: 14, color: p.ink, fontWeight: filter === value ? "600" : "400"}}>
              {[t("全部", "All"), t("照片", "Photos"), t("视频", "Videos")][i]}
            </Text>
          </Pressable>
        ))}
      </View>
      {!!error && !selected && <Body error>{error}</Body>}
      {!filtered.length && (
        <View style={{paddingVertical: 44, alignItems: "center", gap: 18}}>
          <ImageIcon color={p.muted} size={44} strokeWidth={1.2} />
          <Body>{t("这里还没有内容", "Nothing here yet")}</Body>
          <Body>{t("从“眼镜”页面拍摄后，在这里查看。", "Capture from the Glasses tab to see it here.")}</Body>
        </View>
      )}
      <View style={{flexDirection: "row", flexWrap: "wrap", gap: 4}}>
        {filtered.slice(visibleAssetPage * assetPageSize, (visibleAssetPage + 1) * assetPageSize).map((asset, i) => (
          <Pressable
            key={asset.id}
            testID={`media-${asset.id}`}
            accessibilityRole="button"
            accessibilityLabel={`${asset.mime_type.startsWith("video/") ? t("视频", "Video") : t("照片", "Photo")} ${
              visibleAssetPage * assetPageSize + i + 1
            }`}
            onPress={() => {
              setSelectedId(asset.id)
              setSending(false)
            }}
            style={{
              width: "32.5%",
              aspectRatio: 1,
              backgroundColor: p.panel,
              borderRadius: 5,
              overflow: "hidden",
              alignItems: "center",
              justifyContent: "center",
            }}>
            {asset.mime_type.startsWith("image/") ? (
              <Image source={{uri: asset.uri}} style={{width: "100%", height: "100%"}} resizeMode="cover" />
            ) : (
              <>
                <Film color={p.primary} size={32} />
                <Text style={{color: p.muted, fontSize: 12, marginTop: 8}}>{t("视频", "Video")}</Text>
              </>
            )}
          </Pressable>
        ))}
      </View>
      {pages("media", filtered.length, visibleAssetPage, assetPageSize, setAssetPage)}
      {limits && (
        <Footnote>
          {t(
            `已保存的照片和视频保留到你删除，容量上限 ${Math.round(
              limits.max_bytes / 1024 ** 2,
            )} MB。主动发送的任务最多重试 ${Math.round(limits.ttl_ms / 86400000)} 天；只有主动发送的文件才会上传。`,
            `Saved photos and videos remain until you delete them, up to ${Math.round(
              limits.max_bytes / 1024 ** 2,
            )} MB. Delivery tasks expire after ${Math.round(limits.ttl_ms / 86400000)} days; only files you explicitly send are uploaded.`,
          )}
        </Footnote>
      )}
      <Group>
        <Row title={t("发送记录", "Deliveries")} value={`${jobs.length}`} onPress={() => setDeliveries(!deliveries)} />
        <Row
          title={t("本机存储空间", "Local storage")}
          onPress={() =>
            Alert.alert(
              t("调整存储空间", "Change storage limit"),
              t(
                "将媒体容量上限设为 256 MB，保留时间不变。",
                "Set the media limit to 256 MB without changing retention.",
              ),
              [
                {text: t("取消", "Cancel"), style: "cancel"},
                {
                  text: t("设为 256 MB", "Set to 256 MB"),
                  onPress: () => {
                    void run(async () => {
                      const {limits: current} = await mediaStore.capacity()
                      await mediaStore.configure({...current, max_bytes: 256 * 1024 ** 2})
                    })
                  },
                },
              ],
            )
          }
        />
      </Group>
      {deliveries && (
        <>
          <Heading>{t("发送记录", "Deliveries")}</Heading>
          {!jobs.length && <Body>{t("还没有发送记录。", "No deliveries yet.")}</Body>}
          {pages("jobs", jobs.length, visibleJobPage, jobPageSize, setJobPage)}
          {jobs.slice(visibleJobPage * jobPageSize, (visibleJobPage + 1) * jobPageSize).map((job) => (
            <Group key={job.id}>
              <Row
                title={labels[job.state]}
                subtitle={job.asset_id}
                value={t(`已尝试 ${job.attempts} 次`, `${job.attempts} attempts`)}
              />
              {(["failed", "pending"].includes(job.state) ||
                (job.state === "cancelled" && job.error === "CANCELLED")) && (
                <View style={{padding: 12}}>
                  <Action
                    label={t("重试发送", "Retry delivery")}
                    secondary
                    disabled={working}
                    onPress={() => {
                      void run(async () => {
                        await mediaStore.retry(job.id)
                        await mediaStore.drain()
                      })
                    }}
                  />
                </View>
              )}
            </Group>
          ))}
        </>
      )}
      <Modal visible={!!selected} animationType="slide" onRequestClose={close}>
        <SafeAreaView style={{flex: 1, backgroundColor: p.surface}}>
          <View style={{minHeight: 56, flexDirection: "row", alignItems: "center", paddingHorizontal: 16}}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("返回相册", "Back to gallery")}
              onPress={close}
              style={{minHeight: 48, minWidth: 48, justifyContent: "center"}}>
              <ArrowLeft color={p.primary} />
            </Pressable>
            <Text style={{color: p.ink, fontSize: 17, fontWeight: "600"}}>{t("文件详情", "File details")}</Text>
          </View>
          {selected && (
            <ScrollView contentContainerStyle={{padding: 20, gap: 12}} keyboardShouldPersistTaps="handled">
              {selected.mime_type.startsWith("video/") ? (
                <Video
                  source={{uri: selected.uri}}
                  controls
                  paused
                  style={{width: "100%", height: 320, backgroundColor: "#000"}}
                />
              ) : (
                <Image
                  source={{uri: selected.uri}}
                  accessibilityLabel={t("眼镜拍摄的照片", "Photo captured by glasses")}
                  style={{width: "100%", height: 360, backgroundColor: p.panel, borderRadius: 12}}
                  resizeMode="contain"
                />
              )}
              <Body>{`${selected.mime_type} · ${Math.round((selected.bytes ?? 0) / 1024)} KB`}</Body>
              {!selectedManaged && (
                <Footnote>
                  {t(
                    "这是设备提供的媒体引用，此连接尚不支持在 AIOS 中发送或删除它。",
                    "This media reference is supplied by the device. Sending or deleting it in AIOS is unavailable for this connection.",
                  )}
                </Footnote>
              )}
              {!!error && <Body error>{error}</Body>}
              <Action
                label={t("发送到接收地址", "Send to a receiver")}
                disabled={!selectedManaged}
                onPress={() => setSending(!sending)}
              />
              {sending && selectedManaged && (
                <>
                  <Field
                    label={t("接收地址", "Receiver URL")}
                    placeholder="https://…"
                    keyboardType="url"
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={destination}
                    onChangeText={setDestination}
                  />
                  <Footnote>
                    {t(
                      "文件会上传到你填写的地址。请确认接收方。",
                      "This uploads the file to the address you enter. Check the recipient.",
                    )}
                  </Footnote>
                  <Action
                    label={t("确认发送", "Send file")}
                    disabled={!destination.trim() || working}
                    onPress={() => {
                      void run(async () => {
                        await mediaStore.enqueue(selected.id, destination)
                        setSending(false)
                        await mediaStore.drain()
                      })
                    }}
                  />
                </>
              )}
              <Action
                label={t("删除文件", "Delete file")}
                destructive
                disabled={working || !selectedManaged}
                onPress={() => remove(selected)}
              />
            </ScrollView>
          )}
        </SafeAreaView>
      </Modal>
    </View>
  )
}
