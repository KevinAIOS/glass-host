import React from "react"
import {Animated, Image, View} from "react-native"
import {glassesArtworkModel} from "./glasses-model"

// Public candidate: the vendor product renders were removed (third-party artwork, provenance
// not evidenced). Every model shows one original line drawing; see changes/TREATMENTS.md.
const GENERIC = require("../../assets/aios/glasses/generic-glasses.png")
const images = {
  "x3-pro": GENERIC,
  wayfarer: GENERIC,
  headliner: GENERIC,
  scriber: GENERIC,
  blayzer: GENERIC,
} as const

/** The available renders share one front-facing composition; color is deliberately ignored. */
export function GlassesArtwork({width = 278, name, profile}: {width?: number; name?: string; profile?: string}) {
  const model = glassesArtworkModel(name, profile)
  return (
    <View style={{width, aspectRatio: 908 / 448, overflow: "hidden"}} accessibilityElementsHidden importantForAccessibility="no">
      <Image source={images[model]} resizeMode="contain" style={{width: "100%", height: "100%"}} />
    </View>
  )
}

/** Crossfade to a real grayscale render as the connection drops. */
export function FadingGlassesArtwork({width, name, profile, dim}: {width: number; name?: string; profile?: string; dim: Animated.Value}) {
  return (
    <View style={{width, aspectRatio: 908 / 448}} accessibilityElementsHidden importantForAccessibility="no">
      <Animated.View style={{opacity: dim.interpolate({inputRange: [0, 1], outputRange: [1, 0]})}}>
        <GlassesArtwork width={width} name={name} profile={profile} />
      </Animated.View>
      <Animated.View
        style={{position: "absolute", top: 0, left: 0, right: 0, filter: [{grayscale: 1}], opacity: dim.interpolate({inputRange: [0, 1], outputRange: [0, 0.45]})}}>
        <GlassesArtwork width={width} name={name} profile={profile} />
      </Animated.View>
    </View>
  )
}
