import {requestError} from "../../data/request-error"
import React, {useState} from "react"
import {Text, View} from "react-native"
import {EmptyState, FadeIn, Gap, IconTile, ListRow, NavBack, Page, Press, glyphFor} from "../../components/primitives"
import {clock, dayLabel} from "../../data/format"
import {useQuery} from "../../data/store"
import {openTaskFile} from "../../data/task-files"
import {fileSize, type TaskDelivery, type TaskItem} from "../../data/tasks"
import {hub, hubType, numeric} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color

/**
 * One task 可乐's background worked on: every hand-over, newest first. A hand-over is its sentence plus its
 * documents (read here) and files (opened with the phone's own apps: Word, WPS, a PDF reader, the gallery).
 */
export function TaskDetail({route}: {route: HubRoute}) {
  const h = useHub()
  const taskId = route.name === "task" ? route.taskId : ""
  const task = useQuery(taskId ? `task:${taskId}` : null, (s) =>
    s.api.task ? s.api.task(taskId) : Promise.reject(new Error("tasks unavailable")))
  const data = task.data
  const remove = () =>
    h.act(async (confirmed) => {
      const result = await h.source().api.deleteTask!(taskId, confirmed)
      if (result.ok) h.nav.back()
      return result
    }, "danger")
  return (
    <View style={{flex: 1}} testID="task-detail">
      <NavBack
        label="Assets"
        onPress={h.nav.back}
        right={data && h.source().api.deleteTask ? (
          <Press testID="task-delete" accessibilityRole="button" accessibilityLabel="删除这个任务" onPress={() => void remove()}>
            <Text style={{fontSize: 15, color: c.red}}>删除</Text>
          </Press>
        ) : undefined}
      />
      {task.error && !data ? (
        <EmptyState title={requestError(task.error).title} body={requestError(task.error).body} action="重试"
          onAction={() => void task.reload()} />
      ) : data ? (
        <FadeIn style={{flex: 1}}>
          <Page testID="task-deliveries">
            <Text style={[hubType.readerTitle, {color: c.ink}]}>{data.title}</Text>
            <Text style={[hubType.meta, numeric, {marginTop: 6, color: c.weak}]}>
              {data.source} · {data.deliveries.length} 次交付 · 最近 {dayLabel(data.updated_at)} {clock(data.updated_at)}
            </Text>
            <Gap h={20} />
            {data.deliveries.map((delivery, i) => (
              <DeliveryCard key={delivery.delivery_id} hub={h} delivery={delivery} first={i === 0} />
            ))}
          </Page>
        </FadeIn>
      ) : null}
    </View>
  )
}

function DeliveryCard({hub: h, delivery, first}: {hub: Hub; delivery: TaskDelivery; first: boolean}) {
  return (
    <View testID={`task-delivery-${delivery.delivery_id}`}
      style={{backgroundColor: c.card, borderRadius: hub.radius.card, padding: 16, marginBottom: 12}}>
      <Text style={[hubType.meta, numeric, {color: c.weak}]}>
        {first ? "最新 · " : ""}{dayLabel(delivery.created_at)} {clock(delivery.created_at)}
      </Text>
      {!!delivery.explanation && (
        <Text style={{marginTop: 8, fontSize: 15, lineHeight: 23, color: c.ink}}>{delivery.explanation}</Text>
      )}
      {delivery.items.map((item, i) => (
        item.kind === "document"
          ? <DocumentBlock key={item.item_id} item={item} />
          : <FileRow key={item.item_id} hub={h} item={item} last={i === delivery.items.length - 1} />
      ))}
    </View>
  )
}

/** A document reads in place: folded to a few lines, tap to unfold. */
function DocumentBlock({item}: {item: TaskItem}) {
  const [open, setOpen] = useState(false)
  const text = (item.text ?? "").replace(/^#+\s*/gm, "").trim()
  return (
    <Press testID={`task-doc-${item.item_id}`} scale={false} accessibilityRole="button"
      accessibilityLabel={`${item.title}，${open ? "收起" : "展开"}`} onPress={() => setOpen((v) => !v)}
      style={{marginTop: 14, paddingTop: 12, borderTopWidth: 0.5, borderTopColor: c.line}}>
      <View style={{flexDirection: "row", alignItems: "center", gap: 10}}>
        <IconTile glyph={glyphFor("format", "Document")} size={30} />
        <Text style={[hubType.row, {flex: 1, fontWeight: "600", color: c.ink}]} numberOfLines={1}>{item.title}</Text>
        <Text style={[hubType.meta, {color: c.accent}]}>{open ? "收起" : "展开"}</Text>
      </View>
      <Text style={{marginTop: 10, fontSize: 14, lineHeight: 22, color: c.sec}} numberOfLines={open ? undefined : 4}>
        {text}
      </Text>
    </Press>
  )
}

/** A file (Word, PDF, a sheet, a picture): download, then the system share sheet opens it in its own app. */
function FileRow({hub: h, item, last}: {hub: Hub; item: TaskItem; last: boolean}) {
  const [busy, setBusy] = useState(false)
  const open = async () => {
    const api = h.source().api
    if (busy || !api.taskFileRequest) return
    setBusy(true)
    try {
      const ok = await openTaskFile(item, await api.taskFileRequest(item.item_id))
      if (!ok) await h.overlay.confirm({title: "没能打开这个文件", message: "稍后再试一次。", action_label: "好"}, "primary")
    } finally {
      setBusy(false)
    }
  }
  return (
    <View style={{marginTop: 12}}>
      <ListRow
        testID={`task-file-${item.item_id}`}
        title={<Text style={[hubType.row, {color: c.ink}]} numberOfLines={1}>{item.file_name || item.title}</Text>}
        meta={<Text style={[hubType.meta, numeric, {color: c.weak}]}>{busy ? "正在打开…" : fileSize(item.size)}</Text>}
        left={<IconTile glyph={glyphFor("format", "Document")} size={36} />}
        last={last}
        pad={[8, 0]}
        onPress={() => void open()}
      />
    </View>
  )
}
