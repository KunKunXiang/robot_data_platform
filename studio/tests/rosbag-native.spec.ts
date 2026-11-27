import { describe, expect, it } from "vitest";
import { McapWriter } from "@mcap/core";
import type { IWritable } from "@mcap/core";
import { parse as parseRosMsg } from "@foxglove/rosmsg";
import { MessageWriter } from "@foxglove/rosmsg2-serialization";
import { getReaderForSchema, decodeMessage } from "../src/platform/rosbag/rosMsgDefs";
import { McapReader, discoverEpisodes, type McapByteSource } from "../src/platform/rosbag/mcapReader";
import { buildNumericGrid, STATE_TOPIC, ARM_TOPIC, GRIPPER_TOPIC } from "../src/platform/rosbag/numeric";
import type { DecodedMessage } from "../src/platform/rosbag/mcapReader";

class MemoryWritable implements IWritable {
  private chunks: Uint8Array[] = [];
  private pos = 0;
  write(buffer: Uint8Array): Promise<unknown> {
    const copy = new Uint8Array(buffer.length);
    copy.set(buffer);
    this.chunks.push(copy);
    this.pos += buffer.length;
    return Promise.resolve();
  }
  position(): bigint {
    return BigInt(this.pos);
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.pos);
    let o = 0;
    for (const c of this.chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }
}

function byteSource(bytes: Uint8Array): McapByteSource {
  return {
    size: async () => BigInt(bytes.length),
    read: async (offset, length) => bytes.subarray(Number(offset), Number(offset) + Number(length)),
  };
}

const TIME_MSG = `MSG: builtin_interfaces/Time
uint32 sec
uint32 nanosec`;
const HEADER_MSG = `MSG: std_msgs/Header
builtin_interfaces/Time stamp
string frame_id`;
const JOINT_MSG = `MSG: sensor_msgs/JointState
std_msgs/Header header
string[] name
float64[] position
float64[] velocity
float64[] effort`;
const FLOAT_ARRAY_MSG = `MSG: std_msgs/Float64MultiArray
std_msgs/Header header
float64[] data`;
const JOINT_SCHEMA = [JOINT_MSG, HEADER_MSG, TIME_MSG].join("\n=====\n");
const FLOAT_SCHEMA = [FLOAT_ARRAY_MSG, HEADER_MSG, TIME_MSG].join("\n=====\n");

async function makeMcap(): Promise<Uint8Array> {
  const writable = new MemoryWritable();
  const writer = new McapWriter({ writable, useChunks: true, useStatistics: true });
  await writer.start({ profile: "ros2", library: "test" });

  const jointDefs = parseRosMsg(JOINT_SCHEMA, { ros2: true });
  const floatDefs = parseRosMsg(FLOAT_SCHEMA, { ros2: true });
  const jointSchemaId = await writer.registerSchema({
    name: "sensor_msgs/msg/JointState",
    encoding: "ros2msg",
    data: new TextEncoder().encode(JOINT_SCHEMA),
  });
  const floatSchemaId = await writer.registerSchema({
    name: "std_msgs/msg/Float64MultiArray",
    encoding: "ros2msg",
    data: new TextEncoder().encode(FLOAT_SCHEMA),
  });
  const jointChannel = await writer.registerChannel({ schemaId: jointSchemaId, topic: STATE_TOPIC, messageEncoding: "cdr", metadata: new Map() });
  const armChannel = await writer.registerChannel({ schemaId: floatSchemaId, topic: ARM_TOPIC, messageEncoding: "cdr", metadata: new Map() });
  const gripperChannel = await writer.registerChannel({ schemaId: floatSchemaId, topic: GRIPPER_TOPIC, messageEncoding: "cdr", metadata: new Map() });

  const jointWriter = new MessageWriter(jointDefs);
  const floatWriter = new MessageWriter(floatDefs);
  const stamp = { sec: 1, nanosec: 0 };
  for (let i = 0; i < 3; i++) {
    const t = BigInt(1_000_000_000 + i * 33_333_333);
    const joint = jointWriter.writeMessage({
      header: { stamp: { sec: 1, nanosec: i * 33_333_333 } },
      name: ["1", "2", "3", "4", "5", "6"],
      position: [i, i + 1, i + 2, i + 3, i + 4, i + 5],
    });
    await writer.addMessage({ channelId: jointChannel, sequence: i, logTime: t, publishTime: t, data: joint });
    const arm = floatWriter.writeMessage({ header: { stamp }, data: [0.1, 0.2, 0.3, 0.4, 0.5] });
    await writer.addMessage({ channelId: armChannel, sequence: i, logTime: t, publishTime: t, data: arm });
    const gripper = floatWriter.writeMessage({ header: { stamp }, data: [0.7] });
    await writer.addMessage({ channelId: gripperChannel, sequence: i, logTime: t, publishTime: t, data: gripper });
  }
  await writer.end();
  return writable.bytes();
}

describe("rosbag native decoding", () => {
  it("parses ROS2 msg definitions with dependencies", () => {
    const defs = parseRosMsg(JOINT_SCHEMA, { ros2: true });
    expect(defs.length).toBe(3);
    const reader = getReaderForSchema({
      name: "sensor_msgs/msg/JointState",
      encoding: "ros2msg",
      data: new TextEncoder().encode(JOINT_SCHEMA),
    });
    expect(reader).not.toBeNull();
  });

  it("reads episodes, topics and decodes CDR messages from a synthetic mcap", async () => {
    const bytes = await makeMcap();
    expect(bytes.length).toBeGreaterThan(100);
    const reader = await McapReader.open(byteSource(bytes));
    const topics = reader.topics();
    expect(topics.length).toBe(3);
    expect(topics.map((t) => t.name)).toContain(STATE_TOPIC);
    const range = await reader.timeRange();
    expect(range).not.toBeNull();
    expect(range!.count).toBe(9);

    const joints = await reader.readJointStates(STATE_TOPIC);
    expect(joints.length).toBe(3);
    // '1'..'6' should map to canonical joint names; first frame state = [0..5]
    expect(Array.from(joints[0].value.position as ArrayLike<number>)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("samples numeric grid with nearest state and previous action", async () => {
    const bytes = await makeMcap();
    const reader = await McapReader.open(byteSource(bytes));
    const joints = await reader.readJointStates(STATE_TOPIC);
    const arm = await reader.readFloatArray(ARM_TOPIC);
    const gripper = await reader.readFloatArray(GRIPPER_TOPIC);
    const range = (await reader.timeRange())!;
    const grid = buildNumericGrid(range.startNs, 3, 30, joints, arm, gripper);
    expect(grid.observationState.length).toBe(3);
    expect(grid.observationState[0].slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(grid.actionColumns).toBe("action");
    expect(grid.action[0].length).toBe(6);
    expect(grid.action[0].slice(0, 5)).toEqual([0.1, 0.2, 0.3, 0.4, 0.5]);
    expect(grid.action[0][5]).toBe(0.7);
  });

  it("discovers episodes from mcap paths", () => {
    const paths = [
      "episode_0000/episode_0000_0.mcap",
      "episode_0002/episode_0002_0.mcap",
      "episode_0001/episode_0001_0.mcap",
    ];
    const eps = discoverEpisodes(paths);
    expect(eps.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(eps[0].path).toBe("episode_0000/episode_0000_0.mcap");
  });
});

describe("RosbagDataSource virtual dataset", () => {
  it("exposes virtual LeRobot v2.1 metadata and parquet from a rosbag", async () => {
    const bytes = await makeMcap();
    const inner: import("../src/core").DataSource = {
      exists: async (p) => p === "episode_0000/episode_0000_0.mcap",
      readText: async () => { throw new Error("no text"); },
      readBytes: async () => bytes,
      getObjectUrl: async () => { throw new Error("no video in test"); },
      clear: () => {},
      listPaths: async () => ["episode_0000/episode_0000_0.mcap"],
    };
    const { RosbagDataSource } = await import("../src/platform/datasource/RosbagDataSource");
    const ds = new RosbagDataSource(inner, ["episode_0000/episode_0000_0.mcap"]);
    expect(await ds.exists("meta/info.json")).toBe(true);
    const info = JSON.parse(await ds.readText("meta/info.json"));
    expect(info.codebase_version).toBe("v2.1");
    expect(info.source_format).toBe("rosbag2");
    expect(info.total_episodes).toBe(1);
    const eps = (await ds.readText("meta/episodes.jsonl")).trim().split("\n").map(JSON.parse);
    expect(eps[0].episode_index).toBe(0);
    // parquet generation depends on parquet-wasm which needs the browser WASM
    // URL; that path is covered by the export tests and production build.
    expect(await ds.exists("data/chunk-000/episode_000000.parquet")).toBe(true);
    expect((await ds.listPaths()).length).toBeGreaterThan(1);
    ds.clear();
  });
});
