// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The words of the reference model of the tables: the use the tables are put to, the shapes and
 * values of rows, the steps of a sequence and the operations they become, and what is read of the
 * tables after each
 *
 * The rows have the columns of every use (`MODEL_COLUMNS`): a shape, a type, a look the tables
 * keep the values of, keys and values, and two flags. A row is placed by its parent (a table, or
 * a group of a table) and its key. The uses differ by where the dimensions of the rows come from:
 * every row on a plane, or the dimensions read from a value of the row, its type or its look, so
 * that rows of every dimensions are in one table.
 */

import type { CoordinateDimensions } from '@sakuzu/tabane';

/** The dimensions of the rows of a use, by a value they hold */
export interface ModelDimensions {
  /** The column: one each page keeps the values of (`type`), or the tables (`look`) */
  readonly column: 'type' | 'look';
  /** The dimensions of a row by its value (undefined for none) */
  readonly getDimensions: (value: unknown) => CoordinateDimensions;
}

/** A use of the tables: what the points of the rows hold, and what places a row again */
export interface ModelUse {
  /** The name of the use, for the tests */
  readonly name: string;
  /** Where the dimensions of the rows come from (null: every row is `xy`) */
  readonly dimensions: ModelDimensions | null;
  /** The fields whose new value places a row again (`orderFields`) */
  readonly relocating: readonly string[];
}

/** A depth of a shape */
export type ModelDepth = 0 | 1 | 2 | 3;

/** A shape of a row: points nested `depth` deep, with the name of its form and the dimensions */
export interface ModelShape {
  /** The dimensions of its row: each point has a value of each (NaN for one it does not have) */
  readonly dims: CoordinateDimensions;
  readonly name: string;
  readonly depth: ModelDepth;
  readonly points: unknown;
}

/** The flags of a row and of a group */
export type ModelFlag = 'hidden' | 'pinned';

/**
 * The values of a row written to the tables: each one written when its key is there (`'look' in
 * values`), as the tables take a field given. `undefined` is no value, and takes the value off;
 * `null` is no value of the shape and of a flag, and the value null of the type and of the look
 */
export interface ModelRowValues {
  readonly type?: string | null;
  readonly shape?: ModelShape | null;
  /** The look of the row, an object or null (the tables keep these values) */
  readonly look?: Readonly<Record<string, unknown>> | null;
  /** Keys of the `keyed` column, with their values (undefined takes the key off; null is a value) */
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly hidden?: boolean | null;
  readonly pinned?: boolean | null;
}

/**
 * A step of a sequence: what to do, with the rows, groups and tables picked by number among the
 * ones of the model (the model turns it into an operation, or leaves it out when it cannot be
 * done)
 */
export type ModelStep =
  | {
      readonly kind: 'create';
      readonly row: number;
      readonly parent: number;
      readonly seed: number;
    }
  | {
      readonly kind: 'addBlock';
      readonly table: number;
      readonly rows: number;
      readonly seed: number;
    }
  | {
      readonly kind: 'write';
      readonly row: number;
      readonly field: ModelWriteField;
      readonly seed: number;
    }
  /** A write of a row a token keeps deleted, which stays deleted */
  | {
      readonly kind: 'writeDeleted';
      readonly row: number;
      readonly field: ModelWriteField;
      readonly seed: number;
    }
  /**
   * Writes of rows made as one write, each of its own field: of rows not deleted, and of rows a
   * token keeps deleted (`deleted`), which stay deleted
   */
  | {
      readonly kind: 'writeMany';
      readonly writes: ReadonlyArray<{
        readonly row: number;
        readonly field: ModelWriteField;
        readonly seed: number;
        readonly deleted: boolean;
      }>;
    }
  | { readonly kind: 'delete'; readonly rows: readonly number[]; readonly keep: boolean }
  /** Rows a token keeps written not deleted, now and then with values written over */
  | { readonly kind: 'restore'; readonly token: number; readonly seed: number }
  | { readonly kind: 'release'; readonly token: number }
  | { readonly kind: 'forget'; readonly rows: readonly number[] }
  | {
      readonly kind: 'createGroup';
      readonly group: number;
      readonly table: number;
      readonly seed: number;
    }
  | {
      readonly kind: 'writeGroup';
      readonly group: number;
      readonly field: 'key' | 'parent' | 'flag';
      readonly seed: number;
    }
  /** Writes of groups made as one write, each of its own field */
  | {
      readonly kind: 'writeGroupMany';
      readonly writes: ReadonlyArray<{
        readonly group: number;
        readonly field: 'key' | 'parent' | 'flag';
        readonly seed: number;
      }>;
    }
  | { readonly kind: 'deleteGroup'; readonly group: number; readonly keep: boolean }
  | { readonly kind: 'restoreGroup'; readonly token: number };

/**
 * What a write of a row writes: a shape, a look or a type (or takes it off: `unshape`, `unlook`,
 * `untype`), a key, a parent, a flag, a key of the `keyed` column (or takes it off: `unattr`)
 */
export type ModelWriteField =
  | 'shape'
  | 'unshape'
  | 'look'
  | 'unlook'
  | 'type'
  | 'untype'
  | 'key'
  | 'parent'
  | 'flag'
  | 'attr'
  | 'unattr';

/**
 * A new row of an operation: its parent and its key, and the values it is given (a column it is
 * given none of holds no value)
 */
export interface ModelNewRow {
  readonly id: string;
  /** The id of its parent: a table, or a group */
  readonly parent: string;
  readonly key: string;
  readonly values: ModelRowValues;
}

/** An operation on the tables, with the ids it names */
export type ModelOperation =
  | { readonly kind: 'createRows'; readonly rows: readonly ModelNewRow[] }
  | { readonly kind: 'addBlock'; readonly table: string; readonly rows: readonly ModelNewRow[] }
  /**
   * Writes a row: a row not deleted, or, written deleted (`deleted`), a row a token keeps deleted,
   * which stays deleted with the values written
   */
  | {
      readonly kind: 'writeRow';
      readonly id: string;
      readonly parent?: string;
      readonly key?: string;
      readonly values: ModelRowValues;
      readonly deleted?: true;
    }
  /**
   * Writes rows as one write, each the fields of its own (the write selects the rows of each
   * field): each as `writeRow` writes it, the rows named once
   */
  | {
      readonly kind: 'writeRows';
      readonly rows: ReadonlyArray<ModelOperation & { readonly kind: 'writeRow' }>;
    }
  /** Deletes rows, kept by a new token (its number among the tokens of the run) or by none */
  | { readonly kind: 'deleteRows'; readonly ids: readonly string[]; readonly token: number | null }
  /**
   * Writes rows a token keeps not deleted: they come back as they were, with the values given
   * written over (none when omitted)
   */
  | {
      readonly kind: 'restoreRows';
      readonly ids: readonly string[];
      readonly values?: ModelRowValues;
    }
  | { readonly kind: 'release'; readonly token: number }
  | { readonly kind: 'forget'; readonly ids: readonly string[] }
  | {
      readonly kind: 'createGroup';
      readonly id: string;
      readonly handle: number;
      readonly table: string;
      readonly key: string;
      readonly flags: Readonly<Record<ModelFlag, boolean>>;
    }
  | {
      readonly kind: 'writeGroup';
      readonly id: string;
      readonly handle: number;
      readonly key?: string;
      readonly table?: string;
      readonly flags?: Readonly<Partial<Record<ModelFlag, boolean>>>;
    }
  /** Writes groups as one write, each the fields of its own: each as `writeGroup` writes it */
  | {
      readonly kind: 'writeGroups';
      readonly groups: ReadonlyArray<ModelOperation & { readonly kind: 'writeGroup' }>;
    }
  | {
      readonly kind: 'deleteGroup';
      readonly id: string;
      readonly handle: number;
      readonly token: number | null;
    }
  | { readonly kind: 'restoreGroup'; readonly id: string; readonly handle: number };

/** An item of a table as it is read: a row outside a group, or a group with its members */
export type ModelItem =
  | { readonly row: string }
  | { readonly group: string; readonly members: readonly string[] };

/** A row as it is read */
export interface ModelRowRead {
  readonly table: string;
  /** Its group (null outside one) */
  readonly group: string | null;
  readonly key: string;
  /** Its type (undefined for none; null is a value) */
  readonly type: unknown;
  readonly shape: ModelShape | null;
  /** Its look (undefined for none; null is a value) */
  readonly look: unknown;
  readonly attrs: Readonly<Record<string, unknown>>;
  readonly hidden: boolean;
  readonly pinned: boolean;
}

/** A group as it is read */
export interface ModelGroupRead {
  readonly table: string;
  readonly key: string;
  readonly hidden: boolean;
  readonly pinned: boolean;
}

/** What is read of the tables */
export interface ModelSnapshot {
  /** The items of each table, in their order */
  readonly tables: Readonly<Record<string, readonly ModelItem[]>>;
  /** Each row there by its id (`'deleted'`, `'none'` for an id not known or forgotten) */
  readonly rows: Readonly<Record<string, ModelRowRead | 'deleted' | 'none'>>;
  /**
   * Each group the tables hold, by its id: a group not deleted, and a group deleted that a token
   * keeps (it comes back as it was)
   */
  readonly groups: Readonly<Record<string, ModelGroupRead>>;
  /** The keys the rows not deleted hold in the struct column, sorted (`listKeys`) */
  readonly attrKeys: readonly string[];
  /** The rows the tables told that nothing keeps any more, by their ids in order */
  readonly released: readonly string[];
  /** Whether the token of the last write keeps what it deleted (null before any write) */
  readonly kept: boolean | null;
}

/** The tables a sequence runs on, joined to the words of the model */
export interface ModelSubject {
  apply(operation: ModelOperation): void;
  /** Takes in what waits and makes every next version due (after each step) */
  settle(): void;
  read(): ModelSnapshot;
}
