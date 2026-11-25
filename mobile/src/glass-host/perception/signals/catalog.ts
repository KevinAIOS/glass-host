/**
 * The 25 signals of the perception contract (contracts/perception/v1alpha/signals.catalog.json),
 * embedded as data. Generated from the contract file by lanes tooling; `catalog.test.ts`
 * checks it still matches the contract when the contract repository is present.
 * Do not edit by hand.
 */
export type SignalType = "category" | "text" | "number" | "boolean" | "time_of_day"
export type SignalOperator = "eq" | "in" | "contains" | "lt" | "lte" | "gt" | "gte" | "between" | "is" | "changes"
export type SignalParam = {type: "number" | "integer" | "array"; required: boolean; minimum?: number; maximum?: number; minItems?: number; maxItems?: number}
export type SignalDefinition = {
  id: string
  name_zh: string
  type: SignalType
  hierarchical?: boolean
  values?: readonly string[]
  params?: Record<string, SignalParam>
  unit?: string
  permission: string | null
  source: string
  status: "stable" | "preview"
  notes?: string
}

export const SIGNAL_OPERATORS: Record<SignalType, readonly SignalOperator[]> = {"category": ["eq", "in", "changes"], "text": ["eq", "contains", "changes"], "number": ["lt", "lte", "gt", "gte", "between"], "boolean": ["is"], "time_of_day": ["lt", "gt", "between"]}

export const SIGNAL_CATALOG: readonly SignalDefinition[] = [
  {"id": "place.category", "name_zh": "地点类型", "type": "category", "hierarchical": true, "values": ["shopping", "shopping.supermarket", "shopping.mall", "shopping.convenience", "shopping.market", "food", "food.restaurant", "food.cafe", "food.fast_food", "transport", "transport.station", "transport.airport", "transport.metro", "medical", "medical.hospital", "medical.pharmacy", "leisure", "leisure.park", "leisure.gym", "leisure.cinema", "work", "work.office", "education", "education.school", "residential", "unknown"], "permission": "aios.permission.location", "source": "phone+map", "status": "stable", "notes": "A subscription on a parent (shopping) also matches every child (shopping.supermarket). Mapped internally from the map provider's POI types."},
  {"id": "place.name", "name_zh": "地点名称", "type": "text", "permission": "aios.permission.location", "source": "phone+map", "status": "stable", "notes": "The POI name, e.g. 沃尔玛(XX路店). Use contains for brands."},
  {"id": "place.saved", "name_zh": "常去地点", "type": "category", "values": ["home", "work", "other"], "permission": "aios.permission.location", "source": "phone", "status": "stable", "notes": "Home and work are set by the user."},
  {"id": "place.geofence", "name_zh": "地理围栏", "type": "boolean", "params": {"lat": {"type": "number", "required": true, "minimum": -90, "maximum": 90}, "lng": {"type": "number", "required": true, "minimum": -180, "maximum": 180}, "radius_m": {"type": "integer", "required": true, "minimum": 50, "maximum": 5000}}, "permission": "aios.permission.location", "source": "phone", "status": "stable", "notes": "True while the user is inside the circle. Use fire=enter or fire=leave."},
  {"id": "motion.activity", "name_zh": "移动方式", "type": "category", "values": ["still", "walking", "running", "cycling", "vehicle", "unknown"], "permission": "aios.permission.motion", "source": "phone", "status": "preview", "notes": "Preview: many phones sold in China lack Google activity recognition; accuracy may be lower."},
  {"id": "time.local", "name_zh": "本地时间", "type": "time_of_day", "permission": null, "source": "phone", "status": "stable", "notes": "Values are HH:MM in the user's time zone. between may wrap midnight, e.g. [\"22:00\", \"06:00\"]."},
  {"id": "time.weekday", "name_zh": "星期几", "type": "category", "values": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "permission": null, "source": "phone", "status": "stable"},
  {"id": "time.daylight", "name_zh": "白天或夜晚", "type": "category", "values": ["day", "night"], "permission": null, "source": "phone", "status": "stable", "notes": "From sunrise and sunset at the coarse location; falls back to 06:00-18:00 without location."},
  {"id": "weather.temperature", "name_zh": "气温", "type": "number", "unit": "°C", "permission": "aios.permission.location_coarse", "source": "weather_service", "status": "stable"},
  {"id": "weather.condition", "name_zh": "天气", "type": "category", "values": ["clear", "cloudy", "overcast", "rain", "snow", "fog", "haze", "storm"], "permission": "aios.permission.location_coarse", "source": "weather_service", "status": "stable"},
  {"id": "weather.aqi", "name_zh": "空气质量指数", "type": "number", "unit": "AQI", "permission": "aios.permission.location_coarse", "source": "weather_service", "status": "stable"},
  {"id": "head.position", "name_zh": "头部位置", "type": "category", "values": ["up", "down"], "permission": "aios.permission.motion", "source": "glasses", "status": "stable", "notes": "Existing head_position event. Head stillness and dwell time are not signals yet; write them as semantic."},
  {"id": "audio.user_speaking", "name_zh": "用户在说话", "type": "boolean", "permission": "aios.permission.microphone", "source": "glasses", "status": "stable", "notes": "Existing VAD. No audio leaves the device for this signal."},
  {"id": "audio.noise_level", "name_zh": "环境噪声", "type": "number", "unit": "dB", "permission": "aios.permission.microphone", "source": "glasses", "status": "stable", "notes": "Approximate level from microphone loudness, not a calibrated SPL meter."},
  {"id": "audio.keyword", "name_zh": "用户说了关键词", "type": "boolean", "params": {"words": {"type": "array", "required": true, "minItems": 1, "maxItems": 20}}, "permission": "aios.permission.microphone", "source": "transcription", "status": "stable", "notes": "Matched against the user's own transcribed speech. Momentarily true when a word is heard."},
  {"id": "phone.screen", "name_zh": "手机屏幕", "type": "category", "values": ["on", "off"], "permission": "aios.permission.phone_state", "source": "phone", "status": "stable"},
  {"id": "phone.unlocked", "name_zh": "正在使用手机", "type": "boolean", "permission": "aios.permission.phone_state", "source": "phone", "status": "stable", "notes": "Screen on and unlocked. Which app is open is deliberately not exposed."},
  {"id": "phone.in_call", "name_zh": "正在打电话", "type": "boolean", "permission": "aios.permission.phone_state", "source": "phone", "status": "stable"},
  {"id": "phone.headphones", "name_zh": "耳机已连接", "type": "boolean", "permission": "aios.permission.phone_state", "source": "phone", "status": "stable"},
  {"id": "calendar.in_meeting", "name_zh": "日历上正在开会", "type": "boolean", "permission": "aios.permission.calendar", "source": "phone", "status": "stable", "notes": "True during a calendar event the user marked busy. Event titles are not exposed."},
  {"id": "glasses.connected", "name_zh": "眼镜已连接", "type": "boolean", "permission": "aios.permission.status", "source": "phone", "status": "stable"},
  {"id": "glasses.battery", "name_zh": "眼镜电量", "type": "number", "unit": "%", "permission": "aios.permission.status", "source": "glasses", "status": "stable"},
  {"id": "phone.battery", "name_zh": "手机电量", "type": "number", "unit": "%", "permission": "aios.permission.status", "source": "phone", "status": "stable"},
  {"id": "glasses.camera_available", "name_zh": "摄像头可用", "type": "boolean", "permission": "aios.permission.status", "source": "glasses", "status": "stable", "notes": "False while the camera is busy (recording, streaming) or disabled by the user."},
  {"id": "glasses.display_available", "name_zh": "眼镜有屏幕", "type": "boolean", "permission": "aios.permission.status", "source": "glasses", "status": "stable", "notes": "Whether the selected glasses can show text on the lens. False on display-less glasses (Ray-Ban Meta); outputs that need a display then fall back as the Experience and the user allow."},
]

export const SIGNAL_IDS = SIGNAL_CATALOG.map(signal => signal.id)
const byId = new Map(SIGNAL_CATALOG.map(signal => [signal.id, signal]))
export const signalById = (id: string): SignalDefinition | undefined => byId.get(id)
export const operatorsFor = (type: SignalType): readonly SignalOperator[] => SIGNAL_OPERATORS[type]
/** A hierarchical category matches itself and every child: "shopping" matches "shopping.supermarket". */
export const categoryMatches = (definition: SignalDefinition, actual: string, wanted: string) =>
  actual === wanted || (definition.hierarchical === true && actual.startsWith(`${wanted}.`))
