/**
 * The open entry's praxis pages, for every place on its screen that names one
 * (#4210): the panel beside the page and the one under a letter. A page named
 * by a reflection or a letter carries no id, so the panel looks it up here and
 * can then open it.
 */
import { createContext } from 'react';

import { NO_ENTRY_PRAXIS, type EntryPraxis } from './useEntryPraxis';

export interface EntryPraxisAccess extends EntryPraxis {
  /** Leave the entry for one page; absent where there is nowhere to go. */
  open?: (_praxisId: string) => void;
}

export const EntryPraxisContext = createContext<EntryPraxisAccess>(NO_ENTRY_PRAXIS);
