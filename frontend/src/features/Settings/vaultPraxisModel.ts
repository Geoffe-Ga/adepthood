/**
 * Your Corpus's Praxis pages (#3908), shaped for the screen: grouped by how
 * often each is reviewed, and keyword-made the moment either judgment is.
 *
 * Nothing here derives a page or guesses one's derivation: the server says,
 * for each of a page's two judgments, whether the model made it, and a page is
 * presented as the model's only when both say so.
 */
import type { VaultPraxisPage } from '@/api';
import { VAULT_PRAXIS_CADENCES } from '@/api/schemas';

type Cadence = VaultPraxisPage['cadence'];

/** One cadence's pages, in the order the listing gave them. */
export interface PraxisGroup {
  cadence: Cadence;
  pages: VaultPraxisPage[];
}

/** The pages grouped by cadence in Creek's own order (Daily, Seasonal, Situational), none empty. */
export function groupPraxisByCadence(pages: readonly VaultPraxisPage[]): PraxisGroup[] {
  return VAULT_PRAXIS_CADENCES.map((cadence) => ({
    cadence,
    pages: pages.filter((page) => page.cadence === cadence),
  })).filter((group) => group.pages.length > 0);
}

/** Whether a keyword table, not the model, made either of the page's two judgments. */
export function isKeywordMade(page: VaultPraxisPage): boolean {
  return page.derivation.potential === 'keyword' || page.derivation.cadence === 'keyword';
}
