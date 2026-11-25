import type {JsonObject} from "../../../aios/packages/runtime-client/src/index"
export type McpField = {
  key: string
  label: string
  type: "string" | "number" | "integer" | "boolean"
  required: boolean
  choices: string[]
  secret: boolean
  minimum?: number
  maximum?: number
}
export type McpForm = {id: string; message: string; fields: McpField[]; supported: boolean}
const object = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}
export function mcpForms(input: unknown): McpForm[] {
  return Object.entries(object(input)).map(([id, raw]) => {
    const params = object(object(raw).params)
    const schema = object(params.requestedSchema)
    let supported = schema.type === "object"
    const required = Array.isArray(schema.required) ? schema.required : []
    const fields = Object.entries(object(schema.properties)).map(([key, value]): McpField => {
      const field = object(value)
      if (!["string", "number", "integer", "boolean"].includes(String(field.type))) supported = false
      if (Array.isArray(field.enum) && !field.enum.every((item) => typeof item === "string")) supported = false
      return {
        key,
        label: typeof field.title === "string" ? field.title : key,
        type: field.type as McpField["type"],
        required: required.includes(key),
        choices: Array.isArray(field.enum) ? field.enum.filter((item): item is string => typeof item === "string") : [],
        secret: field.format === "password",
        ...(typeof field.minimum === "number" ? {minimum: field.minimum} : {}),
        ...(typeof field.maximum === "number" ? {maximum: field.maximum} : {}),
      }
    })
    return {
      id,
      message: typeof params.message === "string" ? params.message : id,
      fields,
      supported: supported && fields.length > 0,
    }
  })
}
export function mcpResponses(
  forms: McpForm[],
  values: Record<string, Record<string, string>>,
  decision: "accept" | "decline",
): JsonObject {
  const result: JsonObject = {}
  for (const form of forms) {
    if (decision === "decline") {
      result[form.id] = {action: "decline"}
      continue
    }
    if (!form.supported) throw new Error("这个输入格式暂不能在手机提交。")
    const content: JsonObject = {}
    for (const field of form.fields) {
      const raw = values[form.id]?.[field.key] ?? ""
      if (!raw) {
        if (field.required) throw new Error(`请填写「${field.label}」。`)
        continue
      }
      if (field.type === "boolean") {
        if (!["true", "false"].includes(raw)) throw new Error(`请选择「${field.label}」。`)
        content[field.key] = raw === "true"
      } else if (field.type === "number" || field.type === "integer") {
        const value = Number(raw)
        if (
          !Number.isFinite(value) ||
          (field.type === "integer" && !Number.isInteger(value)) ||
          (field.minimum !== undefined && value < field.minimum) ||
          (field.maximum !== undefined && value > field.maximum)
        )
          throw new Error(`请检查「${field.label}」的数值。`)
        content[field.key] = value
      } else {
        if (field.choices.length && !field.choices.includes(raw))
          throw new Error(`请选择「${field.label}」中的一个选项。`)
        content[field.key] = raw
      }
    }
    result[form.id] = {action: "accept", content}
  }
  return result
}
