// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the tests count of the work of the tables (and set, to throw at a step): each is counted
 * where the work is done, over every module of the tables
 */

/**
 * What a test counts and sets of the new rows built into row groups of their own: the rows of the
 * new rows read so far (`rowsRead`: to take the rows of a group out of them, to build them, to
 * build them to be read, and to read the input of one), the times new rows gathered past their
 * bound went out all at once with more live rows after their last ready cut than the bound
 * (`liveCutOut`: live rows that many hold a ready cut, so never), the rows of a creation built to
 * be read taken as its row group, not built again (`readingsTaken`), and a call made as a group is
 * about to be taken in, before anything is changed (`beforeTakingOut`, to throw there)
 *
 * @internal
 */
export const creationWork: {
  rowsRead: number;
  liveCutOut: number;
  readingsTaken: number;
  beforeTakingOut: (() => void) | null;
} = {
  rowsRead: 0,
  liveCutOut: 0,
  readingsTaken: 0,
  beforeTakingOut: null,
};

/**
 * What a test counts of the work on groups: the groups that left a table for another (`left`), the
 * ones that came back to a table that keeps their key, which was the key they had (`cameBackSame`)
 * or another (`cameBackOther`), the reorders waiting dropped and made again without the key of a
 * group that left or was given back its key (`reordersUndone`), the groups looked at to be taken
 * out (`checked`), and the tables searched for rows that name a group (`tablesSearched`)
 *
 * @internal
 */
export const groupWork = {
  left: 0,
  cameBackSame: 0,
  cameBackOther: 0,
  reordersUndone: 0,
  checked: 0,
  tablesSearched: 0,
};

/**
 * What a test counts of the next versions going in: the rows they decide again (`rowsDecided`: the
 * rows of their groups, of the groups they replace, and the rows they left out), the copies of
 * rows they hold that nobody reads, of a row read nowhere (`unreadNowhere`), of a row of the delta
 * of another table (`unreadOfOtherTable`), of a row of the delta written since it was taken
 * (`unreadWrittenSince`), and of a row read in another group and in no delta
 * (`unreadReadElsewhere`); the rows they left out that stay in the delta, as a group reads a copy
 * of them (`droppedReadElsewhere`) or as they are not left out any more (`droppedNotLeftOut`), and
 * the ones put in the delta (`droppedToDelta`); and the references of the rows gone looked at once
 * a version ended, to be freed (`goneLooked`)
 *
 * @internal
 */
export const swapWork = {
  rowsDecided: 0,
  unreadNowhere: 0,
  unreadOfOtherTable: 0,
  unreadWrittenSince: 0,
  unreadReadElsewhere: 0,
  droppedReadElsewhere: 0,
  droppedNotLeftOut: 0,
  droppedToDelta: 0,
  goneLooked: 0,
};

/**
 * What a test counts of the orders of the rows of the tables: the sections of the orders made again
 * (`built`), the rows they put in order (`rowsPlaced`), the items they made (`itemsMade`), the rows
 * read outside the groups compared with the ones before (`extrasCompared`), the rows walked to
 * find the members of a group (`rowsWalked`), the orders listed of sections made
 * (`listedMade`), and the groups whose keys wait found among the items (`movesFound`)
 *
 * @internal
 */
export const orderWork = {
  built: 0,
  rowsPlaced: 0,
  itemsMade: 0,
  extrasCompared: 0,
  rowsWalked: 0,
  listedMade: 0,
  movesFound: 0,
};

/**
 * What a test counts of the record of the operations (`TableRecord`) and of what is derived of it:
 * the lists that had the first of an operation added to them (`listsAdded`), the lists what the
 * sides that draw the rows are told was taken out of (`listsTaken`) and the lists emptied
 * (`listsEmptied`) at the ends of the operations; and the calls of the owners of what is derived
 * to derive (`placesDerived`: the rows read outside the groups, `statesDerived`: the copies of
 * the state, `boxesDerived`: the marks of the index of the boxes, `groupsDerived`: the groups fewer
 * rows name)
 *
 * @internal
 */
export const recordWork = {
  listsAdded: 0,
  listsTaken: 0,
  listsEmptied: 0,
  placesDerived: 0,
  statesDerived: 0,
  boxesDerived: 0,
  groupsDerived: 0,
};
