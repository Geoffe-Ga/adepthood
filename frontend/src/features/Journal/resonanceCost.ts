/** Payment copy follows the server's reading route, never key presence alone. */
import { resonanceExplainerCanContinue, resonanceExplainerCost } from './resonanceExplainerCopy';
import { SOURCE_LABEL_COPY } from './sourceLabel';
import { ownKeyDestination, vaultKeyCost, type VaultKeyVendor } from './vaultKeyCopy';

import { botmasonUsage, vaultRequestKeys, type ResonanceRoute } from '@/api';

const READING = 'reading';

export interface ResonanceCostState {
  copy: string;
  keyNeeded: boolean;
  canContinue: boolean;
  fundingRequired: 'key_required' | 'wallet_exhausted' | null;
  loading: boolean;
  monthlyResetDate: string | null;
  monthlyCap: number | null;
  /**
   * The payer route this copy discloses, sent with the request it confirms so
   * the server refuses a route that has changed since (#3385). ``null`` while
   * the route is unknown, when nothing may be asked at all.
   */
  route: ResonanceRoute | null;
}

/** An absent/failed route read records no payer and authorizes no charge. */
export function unknownCostState(noun: string = READING): ResonanceCostState {
  return {
    keyNeeded: false,
    copy: `We couldn't check how this ${noun} would be paid for. Close this note and try again.`,
    canContinue: false,
    fundingRequired: null,
    loading: false,
    monthlyResetDate: null,
    monthlyCap: null,
    route: null,
  };
}

export const UNKNOWN_COST_STATE: ResonanceCostState = unknownCostState();

type Usage = Awaited<ReturnType<typeof botmasonUsage.get>>;

/** The app asks with the writer's own key, which pays and names who receives it (#3057). */
function ownKeyCost(
  hasKey: boolean,
  noun: string,
  vendor: VaultKeyVendor | null,
): ResonanceCostState {
  const price = resonanceExplainerCost(hasKey, null, null, null, noun);
  return {
    route: 'app_provider',
    keyNeeded: !hasKey,
    copy: hasKey && vendor ? `${price} ${ownKeyDestination(vendor)}` : price,
    canContinue: hasKey,
    fundingRequired: hasKey ? null : 'key_required',
    loading: false,
    monthlyResetDate: null,
    monthlyCap: null,
  };
}

/** A managed vault writes with the writer's own key, which pays (#3437). */
function vaultOwnKeyCost(vendor: VaultKeyVendor, noun: string): ResonanceCostState {
  return {
    route: 'vault_bound',
    keyNeeded: false,
    copy: vaultKeyCost(vendor, noun),
    canContinue: true,
    fundingRequired: null,
    loading: false,
    monthlyResetDate: null,
    monthlyCap: null,
  };
}

function costStateFromUsage(
  usage: Usage,
  hasKey: boolean,
  noun: string,
  ownKey: { vendor: VaultKeyVendor | null; vaultSpends: readonly VaultKeyVendor[] },
): ResonanceCostState {
  if (usage.resonance_route === 'app_provider')
    return appProviderCost(usage, hasKey, noun, ownKey.vendor);
  if (usage.resonance_route !== 'vault_bound') return unknownCostState(noun);
  // Only a vendor the server said this vault writes with makes the key the payer.
  const keyVendor = ownKey.vendor;
  if (hasKey && keyVendor && ownKey.vaultSpends.includes(keyVendor)) {
    return vaultOwnKeyCost(keyVendor, noun);
  }
  // Any other vault reading or first letter spends credits even with an own key (#3281/#3346).
  const canContinue = resonanceExplainerCanContinue(
    false,
    usage.monthly_messages_remaining,
    usage.offering_balance,
  );
  return {
    route: 'vault_bound',
    keyNeeded: false,
    copy: resonanceExplainerCost(
      hasKey,
      usage.monthly_cap,
      usage.monthly_messages_remaining,
      usage.offering_balance,
      noun,
      true,
    ),
    canContinue,
    fundingRequired: canContinue ? null : 'wallet_exhausted',
    loading: false,
    monthlyResetDate: usage.monthly_reset_date,
    monthlyCap: usage.monthly_cap,
  };
}

/** A demo still reserves a wallet unit before the server refunds its labelled result. */
function appProviderCost(
  usage: Usage,
  hasKey: boolean,
  noun: string,
  vendor: VaultKeyVendor | null,
): ResonanceCostState {
  const demoCanContinue =
    usage.resonance_demo_available === true &&
    resonanceExplainerCanContinue(false, usage.monthly_messages_remaining, usage.offering_balance);
  if (hasKey || !demoCanContinue) return ownKeyCost(hasKey, noun, vendor);
  return {
    route: 'app_provider',
    copy: `${SOURCE_LABEL_COPY.demo}. No Adepthood wallet charge.`,
    keyNeeded: false,
    canContinue: true,
    fundingRequired: null,
    loading: false,
    monthlyResetDate: null,
    monthlyCap: null,
  };
}

/** A binding identifies a route, not a guarantee that the vault can answer. */
export async function loadCostState(
  hasKey: boolean,
  noun: string = READING,
  token?: string,
  keyVendor: VaultKeyVendor | null = null,
): Promise<ResonanceCostState> {
  try {
    const usage = await botmasonUsage.get(token);
    const vaultSpends = await vaultSpendsFor(usage, hasKey, keyVendor, token);
    return costStateFromUsage(usage, hasKey, noun, { vendor: keyVendor, vaultSpends });
  } catch {
    return unknownCostState(noun);
  }
}

/**
 * Ask whether a vault-bound writer's vault would spend their own key (#3437).
 *
 * Only a key holder on the vault route is asked, so the usage snapshot alone
 * still prices every other reading. A failed answer reads as "none": the
 * writer is then shown the credit price, never told a key pays that might not.
 */
async function vaultSpendsFor(
  usage: Usage,
  hasKey: boolean,
  keyVendor: VaultKeyVendor | null,
  token?: string,
): Promise<readonly VaultKeyVendor[]> {
  if (!hasKey || keyVendor === null || usage.resonance_route !== 'vault_bound') return [];
  try {
    return await vaultRequestKeys.get(token);
  } catch {
    return [];
  }
}
