import React from "react"
import {ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View, useColorScheme} from "react-native"
import type {TextInputProps} from "react-native"
import {ChevronRight} from "lucide-react-native"
import {dark, light, type, corners} from "./theme"
export const usePalette = () => (useColorScheme() === "dark" ? dark : light)
export function Title({children}: React.PropsWithChildren) {
  const p = usePalette()
  return (
    <Text accessibilityRole="header" style={[type.title, {color: p.ink, marginBottom: 20}]}>
      {children}
    </Text>
  )
}
export function Heading({children}: React.PropsWithChildren) {
  const p = usePalette()
  return (
    <Text accessibilityRole="header" style={[type.heading, {color: p.ink, marginTop: 24, marginBottom: 12}]}>
      {children}
    </Text>
  )
}
export function Body({children, error = false}: React.PropsWithChildren<{error?: boolean}>) {
  const p = usePalette()
  return (
    <Text accessibilityRole={error ? "alert" : undefined} style={[type.body, {color: error ? p.error : p.muted}]}>
      {children}
    </Text>
  )
}
export function Footnote({children}: React.PropsWithChildren) {
  const p = usePalette()
  return (
    <Text style={[type.caption, {color: p.muted, marginHorizontal: 16, marginTop: 9, marginBottom: 20}]}>
      {children}
    </Text>
  )
}
export function Group({children}: React.PropsWithChildren) {
  const p = usePalette()
  return (
    <View style={{backgroundColor: p.panel, borderRadius: corners.group, overflow: "hidden", marginBottom: 12}}>
      {children}
    </View>
  )
}
export function Row({
  title,
  subtitle,
  value,
  icon,
  onPress,
  id,
  destructive = false,
  disabled = false,
}: {
  title: string
  subtitle?: string
  value?: string
  icon?: React.ReactNode
  onPress?(): void
  id?: string
  destructive?: boolean
  disabled?: boolean
}) {
  const p = usePalette()
  const content = (
    <>
      {icon && (
        <View
          style={{
            width: 30,
            height: 30,
            borderRadius: 8,
            backgroundColor: p.soft,
            alignItems: "center",
            justifyContent: "center",
          }}>
          {icon}
        </View>
      )}
      <View style={{flex: 1, gap: 2}}>
        <Text style={[type.body, {color: destructive ? p.error : p.ink}]}>{title}</Text>
        {!!subtitle && <Text style={[type.caption, {color: p.muted}]}>{subtitle}</Text>}
      </View>
      {!!value && <Text style={[type.caption, {color: p.muted, maxWidth: "40%", textAlign: "right"}]}>{value}</Text>}
      {onPress && <ChevronRight size={17} color={p.muted} accessibilityElementsHidden />}
    </>
  )
  const style = {
    minHeight: 56,
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: p.line,
  }
  return onPress ? (
    <Pressable
      testID={id}
      accessibilityRole="button"
      accessibilityState={{disabled}}
      disabled={disabled}
      onPress={onPress}
      style={({pressed}) => [style, {opacity: disabled ? 0.45 : pressed ? 0.65 : 1}]}>
      {content}
    </Pressable>
  ) : (
    <View testID={id} style={style}>
      {content}
    </View>
  )
}
export function Action({
  label,
  onPress,
  id,
  secondary = false,
  destructive = false,
  disabled = false,
  busy = false,
}: {
  label: string
  onPress(): void
  id?: string
  secondary?: boolean
  destructive?: boolean
  disabled?: boolean
  busy?: boolean
}) {
  const p = usePalette()
  const color = destructive ? p.error : secondary ? p.primary : p.onPrimary
  return (
    <Pressable
      testID={id}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{disabled: disabled || busy, busy}}
      disabled={disabled || busy}
      onPress={onPress}
      style={({pressed}) => ({
        minHeight: 52,
        padding: 14,
        borderRadius: corners.button,
        marginVertical: 5,
        backgroundColor: secondary || destructive ? p.soft : p.primary,
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}>
      {busy && <ActivityIndicator color={color} />}
      <Text style={{fontSize: 16, lineHeight: 24, fontWeight: "600", color, textAlign: "center", flexShrink: 1}}>
        {label}
      </Text>
    </Pressable>
  )
}
export function Field({label, ...props}: TextInputProps & {label: string}) {
  const p = usePalette()
  return (
    <View style={{gap: 7, marginVertical: 10}}>
      <Text style={[type.caption, {color: p.muted}]}>{label}</Text>
      <TextInput
        {...props}
        accessibilityLabel={label}
        placeholderTextColor={p.muted}
        style={[
          {
            fontSize: 16,
            lineHeight: 24,
            color: p.ink,
            backgroundColor: p.panel,
            borderRadius: corners.input,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.line,
            minHeight: 52,
            padding: 14,
          },
          props.style,
        ]}
      />
    </View>
  )
}
