import React from "react"
import {Pressable, ScrollView, Text, View} from "react-native"
import {useSafeAreaInsets} from "react-native-safe-area-context"
import {BackArrow, Gap, glyphFor} from "../../components/primitives"
import {useQuery} from "../../data/store"
import type {MarketCard, StoryAppBlock, StoryBlock} from "../../data/types"
import {hub, hubType} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"
import {AppRow, HeroArt, HeroTitle, MarketRow, STORY_KICKER, iconUrlOf, useInstaller} from "./Market"

const c = hub.color

/**
 * The contract ships a story as one list of blocks (phone/v1alpha Story). Read
 * the page's shape back out of it: everything before the first heading is the
 * opener, each heading starts a section, and the Experiences that follow a
 * heading are that section's list.
 */
export type StoryItem = {kind: "experience"; card: MarketCard; note?: string} | {kind: "app"; app: StoryAppBlock["app"]; note?: string}
export type StorySection = {title: string; note: string; items: StoryItem[]}
export function storySections(blocks: readonly StoryBlock[]) {
  const opener: string[] = []
  const sections: StorySection[] = []
  const add = (item: StoryItem) => {
    const current = sections[sections.length - 1]
    if (current) current.items.push(item)
    else sections.push({title: "", note: "", items: [item]})
  }
  for (const block of blocks) {
    const current = sections[sections.length - 1]
    if (block.type === "experience") {
      add({kind: "experience", card: block.card, note: block.note})
    } else if (block.type === "app") {
      // The Apps that ship with AIOS: the backend adds these blocks; they open, they are not installed.
      add({kind: "app", app: block.app, note: block.note})
    } else if (block.type === "heading") {
      sections.push({title: block.text, note: "", items: []})
    } else if (!current) {
      opener.push(block.text)
    } else {
      current.note = current.note ? `${current.note}\n${block.text}` : block.text
    }
  }
  return {opener: opener.join("\n"), sections}
}

/** The Experience the cover art is drawn from: the first one the story names. */
export function storyHero(blocks: readonly StoryBlock[]): MarketCard | undefined {
  for (const block of blocks) if (block.type === "experience") return block.card
  return undefined
}
/** 「它会把纪要写好」: the story's own line about one item, under the row's summary. */
export const itemMeta = (item: StoryItem, fallback: string) => item.note ?? fallback

/**
 * 专题：整幅的头图画到状态栏下面，左上一个圆的返回；下面一段引子，然后几组
 * （标题、说明、Experience 列表，列表里的安装是赭色描边）。
 */
export function Story({route}: {route: HubRoute}) {
  const storyId = route.name === "story" ? route.storyId : ""
  const h = useHub()
  const insets = useSafeAreaInsets()
  const installer = useInstaller(h)
  const story = useQuery(`story:${storyId}`, (s) => s.extras.story(storyId))
  const data = story.data
  const back = (
    <Pressable
      testID="back"
      accessibilityRole="button"
      accessibilityLabel="返回"
      hitSlop={10}
      onPress={h.nav.back}
      style={{position: "absolute", left: 14, top: insets.top + 2, width: 34, height: 34, alignItems: "center", justifyContent: "center"}}>
      <View style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 17, backgroundColor: c.white, opacity: 0.86}} />
      <BackArrow color={c.ink} size={16} />
    </Pressable>
  )
  if (!data) return <View style={{flex: 1, paddingTop: insets.top}}>{back}</View>

  const blocks = data.blocks as readonly StoryBlock[]
  const hero = storyHero(blocks)
  const {opener, sections} = storySections(blocks)
  const heroGlyph = glyphFor("experience", hero?.name ?? data.title, hero?.slug ?? data.story_id)
  return (
    <View style={{flex: 1}}>
      <ScrollView testID="story" showsVerticalScrollIndicator={false} contentContainerStyle={{paddingBottom: 40 + insets.bottom}}>
        <View style={{height: 286, overflow: "hidden"}}>
          <HeroArt base={heroGlyph.bg} coverUrl={iconUrlOf(data.cover_url)} />
          <View style={{position: "absolute", left: 16, right: 16, bottom: 15}}>
            <Text style={[hubType.section, {color: c.white, opacity: 0.78, marginBottom: 8}]}>{STORY_KICKER}</Text>
            <HeroTitle title={data.title} subtitle={data.subtitle ?? ""} />
          </View>
        </View>
        <View style={{paddingHorizontal: hub.space.page}}>
          {opener ? (
            <Text style={{paddingTop: 18, paddingHorizontal: 2, fontSize: 15, lineHeight: 27, color: c.ink}}>{opener}</Text>
          ) : (
            <Gap h={18} />
          )}
          {sections.map((section, index) => (
            <View key={`${section.title}-${index}`}>
              <Gap h={26} />
              {section.title ? (
                <Text accessibilityRole="header" style={{paddingHorizontal: 2, paddingBottom: 6, fontSize: 17, fontWeight: "600", letterSpacing: -0.25, lineHeight: 24, color: c.ink}}>
                  {section.title}
                </Text>
              ) : null}
              {section.note ? (
                <Text style={{paddingHorizontal: 2, paddingBottom: 12, fontSize: 13, lineHeight: 22, color: c.sec}}>{section.note}</Text>
              ) : null}
              {section.items.map((item, i) =>
                item.kind === "experience" ? (
                  <MarketRow
                    key={item.card.slug}
                    card={item.card}
                    installer={installer}
                    last={i === section.items.length - 1}
                    onPress={() => h.nav.push({name: "market-experience", slug: item.card.slug})}
                  />
                ) : (
                  <AppRow
                    key={item.app.id}
                    app={{id: item.app.id, name: item.app.name, summary: itemMeta(item, item.app.summary), iconUrl: iconUrlOf(item.app.icon_url)}}
                    last={i === section.items.length - 1}
                    onOpen={() => h.nav.push({name: "app", appId: item.app.id})}
                  />
                ),
              )}
            </View>
          ))}
        </View>
      </ScrollView>
      {back}
    </View>
  )
}
