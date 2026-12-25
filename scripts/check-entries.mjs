// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Imports the two entries of the package built, by the names its users write, and sees that the
 * tables made by one are read by the other
 */

import { createTables } from '@sakuzu/kasane';
import { listPages } from '@sakuzu/kasane/render';

const { tables } = createTables({ columns: { kind: 'value' } });
listPages(tables);
console.log('both entries import, and one reads the tables of the other');
