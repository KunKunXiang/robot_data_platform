/**
 * Build the virtual LeRobot v2.1 parquet for one rosbag episode.
 *
 * Column set mirrors `bridge/rosbag_studio_preview.py`:
 * timestamp, frame_index, episode_index, index, task_index,
 * observation.state, action (or action.arm/action.gripper).
 */
import * as arrow from "apache-arrow";
import type { Table } from "apache-arrow";
import { tableToParquetBytes } from "../export/ParquetWriter";
import type { NumericGrid } from "./numeric";

export interface ParquetEpisodeInput {
  episodeIndex: number;
  count: number;
  fps: number;
  /** Global row offset across all episodes. */
  rowOffset: number;
  /** Index of the episode's task label in the virtual meta/tasks.jsonl. */
  taskIndex: number;
  numeric: NumericGrid;
}

function scalarVector(values: ArrayLike<number>, type: arrow.DataType): arrow.Vector {
  return arrow.vectorFromArray(Array.from(values), type);
}

/** Fixed-size numeric list column (e.g. observation.state: float32[6]). */
function listVector(rows: number[][], width: number): arrow.Vector {
  const type = new arrow.FixedSizeList(width, new arrow.Field("item", new arrow.Float32(), true));
  return arrow.vectorFromArray(rows, type);
}

/**
 * Create the Arrow table for one episode. Action shape follows whichever
 * arm/gripper topics were present: a single 6-dim `action`, or the split
 * `action.arm`/`action.gripper` columns.
 */
export async function buildEpisodeParquet(input: ParquetEpisodeInput): Promise<Uint8Array> {
  const { episodeIndex, count, fps, rowOffset, taskIndex, numeric } = input;
  const timestamp = new Float32Array(count);
  const frameIndex = new Int32Array(count);
  const episodeIndexCol = new Int32Array(count);
  const indexCol = new Int32Array(count);
  const taskIndexCol = new Int32Array(count);

  for (let i = 0; i < count; i++) {
    timestamp[i] = i / fps;
    frameIndex[i] = i;
    episodeIndexCol[i] = episodeIndex;
    indexCol[i] = rowOffset + i;
    taskIndexCol[i] = taskIndex;
  }

  const stateWidth = count ? numeric.observationState[0].length : 6;
  const actionWidth = count ? numeric.action[0].length : 6;

  const columns: Record<string, arrow.Vector> = {
    timestamp: scalarVector(timestamp, new arrow.Float32()),
    frame_index: scalarVector(frameIndex, new arrow.Int32()),
    episode_index: scalarVector(episodeIndexCol, new arrow.Int32()),
    index: scalarVector(indexCol, new arrow.Int32()),
    task_index: scalarVector(taskIndexCol, new arrow.Int32()),
    "observation.state": listVector(numeric.observationState, stateWidth),
  };

  const actionColumn =
    numeric.actionColumns === "action" ? "action" : numeric.actionColumns;
  columns[actionColumn] = listVector(numeric.action, actionWidth);

  const table: Table = new arrow.Table(columns);
  return tableToParquetBytes(table);
}
