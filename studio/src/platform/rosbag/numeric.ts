/**
 * Numeric signal sampling, ported from `bridge/rosbag_studio_preview.py`.
 *
 * JointState `/joint_states` -> `observation.state` (nearest neighbour),
 * arm + gripper Float64MultiArray -> `action` (previous-value carry).
 */
import type { JointStateMsg, Float64MultiArrayMsg } from "./rosMsgDefs";
import type { DecodedMessage } from "./mcapReader";

export const JOINT_NAMES = [
  "shoulder_pan",
  "shoulder_lift",
  "elbow_flex",
  "wrist_flex",
  "wrist_roll",
  "gripper",
] as const;

export const STATE_TOPIC = "/joint_states";
export const ARM_TOPIC = "/arm_position_controller/commands";
export const GRIPPER_TOPIC = "/gripper_position_controller/commands";

interface Sample {
  t: number;
  values: number[];
}

/**
 * Sample a sorted signal at time t.
 * `previous=true` carries the last value before t (NaN when none), matching
 * Python's command sampling. Otherwise picks the nearer of the two neighbours.
 */
function sampleAt(sorted: Sample[], t: number, previous: boolean): number[] | null {
  if (!sorted.length) return null;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  // lo is first index with t > query, so lo-1 is the left neighbour.
  if (lo === 0) {
    return previous ? new Array(sorted[0].values.length).fill(NaN) : sorted[0].values;
  }
  const left = sorted[lo - 1];
  if (previous) return left.values;
  if (lo >= sorted.length) return left.values;
  const right = sorted[lo];
  return Math.abs(t - right.t) < Math.abs(t - left.t) ? right.values : left.values;
}

/** rosmsg2 may return array fields as object-shaped arrays; normalise. */
function toArray(value: unknown): unknown[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "object") return Object.values(value as Record<string, unknown>);
  return [];
}

function jointStateSamples(msgs: DecodedMessage<JointStateMsg>[]): Sample[] {
  const out: Sample[] = [];
  for (const m of msgs) {
    const names = toArray(m.value?.name).map(String);
    const positions = toArray(m.value?.position).map(Number);
    if (!names.length || names.length !== positions.length) continue;
    // Python maps '1'..'6' back to JOINT_NAMES for older firmware: in that
    // case position[i] directly corresponds to JOINT_NAMES[i], not a name lookup.
    const numeric = names.length === 6 && names.every((n, i) => String(i + 1) === n);
    const order = numeric
      ? [0, 1, 2, 3, 4, 5]
      : JOINT_NAMES.map((n) => names.indexOf(n));
    const values = order.map((idx) => (idx >= 0 && Number.isFinite(positions[idx]) ? positions[idx] : NaN));
    out.push({ t: m.receiveNs, values });
  }
  return out.sort((a, b) => a.t - b.t);
}

function floatArraySamples(msgs: DecodedMessage<Float64MultiArrayMsg>[]): Sample[] {
  const out: Sample[] = [];
  for (const m of msgs) {
    const values = toArray(m.value?.data).map(Number);
    if (!values.length) continue;
    out.push({ t: m.receiveNs, values });
  }
  return out.sort((a, b) => a.t - b.t);
}

export interface NumericGrid {
  /** Six joint values per frame (state). */
  observationState: number[][];
  /** Action rows: either 6-dim combined, or arm/gripper separate. */
  action: number[][];
  actionColumns: "action" | "action.arm" | "action.gripper";
  count: number;
}

/**
 * Build per-frame numeric grid on [startNs, startNs + count*frameNs).
 */
export function buildNumericGrid(
  startNs: number,
  count: number,
  fps: number,
  jointMsgs: DecodedMessage<JointStateMsg>[],
  armMsgs: DecodedMessage<Float64MultiArrayMsg>[],
  gripperMsgs: DecodedMessage<Float64MultiArrayMsg>[],
): NumericGrid {
  const state = jointStateSamples(jointMsgs);
  const arm = floatArraySamples(armMsgs);
  const gripper = floatArraySamples(gripperMsgs);
  const frameNs = 1_000_000_000 / fps;
  const observationState: number[][] = [];
  const action: number[][] = [];

  for (let i = 0; i < count; i++) {
    const t = startNs + i * frameNs;
    observationState.push(sampleAt(state, t, false) ?? new Array(6).fill(NaN));
    if (arm.length && gripper.length) {
      const a = sampleAt(arm, t, true) ?? [];
      const g = sampleAt(gripper, t, true) ?? [];
      action.push([...(a.length ? a.slice(0, 5) : new Array(5).fill(NaN)), g[0] ?? NaN]);
    } else if (arm.length) {
      action.push(sampleAt(arm, t, true) ?? []);
    } else if (gripper.length) {
      action.push(sampleAt(gripper, t, true) ?? []);
    } else {
      action.push(new Array(6).fill(NaN));
    }
  }

  const actionColumns: NumericGrid["actionColumns"] =
    arm.length && gripper.length ? "action" : arm.length ? "action.arm" : "action.gripper";
  return { observationState, action, actionColumns, count };
}
