# Changelog

All notable changes to `@sakuzu/kasane` are recorded here. This file follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The package follows semantic versioning, and
each version published is tagged `vX.Y.Z`.

## [1.0.0] - 2026-12-25

The first version.

### Added

In `@sakuzu/kasane`:

- `createTables` makes the tables, as a reading side (`Tables`, `TableView`) and a writing side
  (`TablesWriter`). The columns are named by the user, of the types `shape`, `flag`, `value` and
  `struct`
- Rows are written with `writeRows`, groups with `writeGroups`, and each returns what it changed. A
  write that throws changed nothing
- Rows are read by id, by their place in the order, by a box, and in batches (`scan`); their values
  with `readValues`, as values or, for shapes, as columns
- Deleted rows are kept for an undo by a token (`createRestoreToken`, `release`)
- Bits of state per row, and masks that leave rows out of what is visible or listed
- `createPageBuilder`, `mergePages` and `transferList` build pages in a Worker, and `addPages`
  takes them in without a copy
- `rebuildPages` takes what was written into the pages, within a time you give
- Points of 2, 3 or 4 dimensions, each row its own, in one table

In `@sakuzu/kasane/render`, which is experimental: the pages and their columns, for a side that draws.

What to know before you use it:

- The pages are rebuilt only when `rebuildPages`, or `rebuild` of the entry for drawing, is called
- The ids of deleted rows are kept until `forgetIds` is called
- What is in memory is all there is: Kasane saves nothing

[1.0.0]: https://github.com/sakuzu/kasane-ts/releases/tag/v1.0.0
