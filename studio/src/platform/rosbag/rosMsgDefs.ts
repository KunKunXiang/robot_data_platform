/**
 * ROS 2 message definitions for MCAP CDR decoding.
 *
 * MCAP schemas written by rosbag2 carry the full `.msg` text in `schema.data`
 * (encoding `ros2msg`), so the preferred path is to parse that at runtime via
 * `getReaderForSchema()`. The built-in definitions below are a fallback for
 * bags whose schema is missing or uses a different encoding, and document the
 * exact fields this subsystem needs.
 */
import { parse as parseRosMsg } from "@foxglove/rosmsg";
import { MessageReader } from "@foxglove/rosmsg2-serialization";

type MessageDefinition = ReturnType<typeof parseRosMsg>[number];

// rosmsg.parse expects each definition block to start with `MSG: <type>`;
// dependent types are separated by `=====`. ROS2 schema names in MCAP use the
// `pkg/msg/Type` form, so both spellings are registered.
const DEFS: Record<string, string> = {
  time: `MSG: builtin_interfaces/Time
uint32 sec
uint32 nanosec`,
  header: `MSG: std_msgs/Header
builtin_interfaces/Time stamp
string frame_id`,
  jointState: `MSG: sensor_msgs/JointState
std_msgs/Header header
string[] name
float64[] position
float64[] velocity
float64[] effort`,
  floatArray: `MSG: std_msgs/Float64MultiArray
std_msgs/Header header
float64[] data`,
  image: `MSG: sensor_msgs/Image
std_msgs/Header header
uint32 height
uint32 width
string encoding
uint8 is_bigendian
uint32 step
uint8[] data`,
  compressedImage: `MSG: sensor_msgs/CompressedImage
std_msgs/Header header
string format
uint8[] data`,
};

/**
 * Full definition text for each ROS type, keyed by both spellings.
 * IMPORTANT: rosmsg treats the FIRST definition as the top-level type;
 * dependent types must follow it.
 */
const BUILTIN: Record<string, string> = {
  "builtin_interfaces/Time": DEFS.time,
  "builtin_interfaces/msg/Time": DEFS.time,
  "std_msgs/Header": [DEFS.header, DEFS.time].join("\n=====\n"),
  "std_msgs/msg/Header": [DEFS.header, DEFS.time].join("\n=====\n"),
  "sensor_msgs/JointState": [DEFS.jointState, DEFS.header, DEFS.time].join("\n=====\n"),
  "sensor_msgs/msg/JointState": [DEFS.jointState, DEFS.header, DEFS.time].join("\n=====\n"),
  "std_msgs/Float64MultiArray": [DEFS.floatArray, DEFS.header, DEFS.time].join("\n=====\n"),
  "std_msgs/msg/Float64MultiArray": [DEFS.floatArray, DEFS.header, DEFS.time].join("\n=====\n"),
  "sensor_msgs/Image": [DEFS.image, DEFS.header, DEFS.time].join("\n=====\n"),
  "sensor_msgs/msg/Image": [DEFS.image, DEFS.header, DEFS.time].join("\n=====\n"),
  "sensor_msgs/CompressedImage": [DEFS.compressedImage, DEFS.header, DEFS.time].join("\n=====\n"),
  "sensor_msgs/msg/CompressedImage": [DEFS.compressedImage, DEFS.header, DEFS.time].join("\n=====\n"),
};

/** Fields required from a decoded message, kept minimal and stable. */
export interface RosHeader {
  stamp: { sec: number; nanosec: number };
  frame_id?: string;
}
export interface JointStateMsg {
  header?: RosHeader;
  name: string[];
  position: number[];
}
export interface Float64MultiArrayMsg {
  header?: RosHeader;
  data: number[];
}
export interface ImageMsg {
  header: RosHeader;
  height: number;
  width: number;
  encoding: string;
  is_bigendian: number;
  step: number;
  data: Uint8Array;
}
export interface CompressedImageMsg {
  header: RosHeader;
  format: string;
  data: Uint8Array;
}

/** mcap schema descriptor (only the fields we consume). */
export interface SchemaLike {
  name?: string;
  encoding?: string;
  data?: Uint8Array;
}

function normalizeRosName(name: string): string {
  return name.replace(/\/msg\//, "/");
}

function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") return new TextDecoder().decode(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

const readerCache = new Map<string, MessageReader>();

/**
 * Build a MessageReader for an mcap schema.
 *
 * rosbag2 mcap stores `schema.data` as the full `.msg` definition (`ros2msg`
 * encoding), which may include all dependent types separated by `=====` lines.
 * We parse that directly; if it fails we fall back to the built-in definition
 * matched by the schema name, then assemble dependencies.
 */
export function getReaderForSchema(schema: SchemaLike | undefined): MessageReader | null {
  if (!schema) return null;
  const cacheKey = `${schema.name ?? ""}|${schema.encoding ?? ""}|${schema.data?.byteLength ?? 0}`;
  const cached = readerCache.get(cacheKey);
  if (cached) return cached;

  let definitions: MessageDefinition[] | null = null;

  // Prefer the real schema.data: rosbag2 mcap stores the complete .msg text
  // (with dependencies) in the top-level-first order that rosmsg expects.
  // Verified against actual SO-101 recordings (JointState / CompressedImage).
  if (schema.data && schema.data.byteLength > 0) {
    const text = decodeUtf8(schema.data);
    try {
      definitions = parseRosMsg(text, { ros2: true });
    } catch {
      definitions = null;
    }
  }

  // Fallback for bags whose schema.data is missing/incomplete.
  if (!definitions && schema.name) {
    const builtin = BUILTIN[schema.name] ?? BUILTIN[normalizeRosName(schema.name)];
    if (builtin) {
      definitions = parseRosMsg(builtin, { ros2: true });
    }
  }

  if (!definitions) return null;
  const reader = new MessageReader(definitions);
  readerCache.set(cacheKey, reader);
  return reader;
}

/** Decode a message payload with the reader matched to its schema. */
export function decodeMessage<T>(reader: MessageReader | null, data: Uint8Array): T | null {
  if (!reader) return null;
  try {
    return reader.readMessage<T>(data);
  } catch {
    return null;
  }
}

/** nanoseconds from a ROS2 builtin_interfaces/Time stamp. */
export function stampToNs(stamp: { sec: number; nanosec: number } | undefined): number {
  if (!stamp) return 0;
  return stamp.sec * 1_000_000_000 + stamp.nanosec;
}
