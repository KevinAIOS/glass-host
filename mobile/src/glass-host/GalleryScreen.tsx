import React, {useEffect, useState} from "react"
import {getLocales} from "expo-localization"
import type {Event} from "../../../aios/packages/glass-contract/src/index.js"
import {mediaStore} from "./media-native"
import {hostPlatform} from "./platform"
import {MediaPanel} from "./MediaPanel"
import {Body} from "./ui"
type Assets = Extract<Event, {name: "aios.gallery.assets"}>["payload"]["assets"]
// Saved media is available without a connected device. Reading never captures,
// starts a sync, requests a permission, or queues an upload.
export function GalleryScreen() {
  const [assets, setAssets] = useState<Assets>([])
  const [managedAssets, setManagedAssets] = useState<{id: string; uri: string}[]>([])
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true,
      revision = 0
    const refresh = () => {
      const request = ++revision
      void mediaStore
        .list()
        .then((items) => {
          if (active && request === revision) {
            setManagedAssets(items.map(({id, uri}) => ({id, uri})))
            setAssets(items.map((item) => ({...item, kind: "aios.media.reference" as const})))
            setError(false)
          }
        })
        .catch(() => {
          if (active) setError(true)
        })
    }
    const remove = mediaStore.subscribe(refresh)
    const events = hostPlatform.onEvent((event) => {
      if (event.name === "aios.gallery.assets" && active) {
        revision++
        setAssets(event.payload.assets)
      }
    })
    refresh()
    return () => {
      active = false
      remove()
      events()
    }
  }, [])
  return (
    <>
      {error && (
        <Body error>
          {getLocales()[0]?.languageCode === "zh"
            ? "无法读取本地相册，请重新打开相册重试。"
            : "Could not read the local gallery. Reopen Gallery to retry."}
        </Body>
      )}
      <MediaPanel
        managedAssets={managedAssets}
        assets={assets}
        onDeleted={(id) => setAssets((old) => old.filter((asset) => asset.id !== id))}
      />
    </>
  )
}
