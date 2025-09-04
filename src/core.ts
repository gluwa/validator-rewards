import { ApiPromise, WsProvider } from '@polkadot/api';

export const MAX_ERA = 84;

export type UnpaidEraReward = {
    era: number;
    points: number;
    claimedPages: number[];
    totalPages: number | null;
    pagesToClaim: number;
    fullyClaimed: boolean;
};

export async function connect(): Promise<ApiPromise> {
    return ApiPromise.create({ provider: new WsProvider(process.env.WS_URL), noInitWarn: true });
}

export async function getActiveEra(api: ApiPromise): Promise<number> {
    const activeEra: any = await api.query.staking.activeEra();
    return activeEra.unwrap().index.toNumber();
}

// helper to detect if the chain has been upgraded or not
function supportsPagedRewards(api: ApiPromise): boolean {
    const s = (api.query.staking as any) ?? {};
    return !!s.claimedRewards && typeof s.claimedRewards.multi === 'function' &&
        !!s.erasStakersOverview && typeof s.erasStakersOverview.multi === 'function';
}

// helper to preload legacy claimed eras from staking.ledger
async function preloadLegacyClaims(
    api: ApiPromise,
    targets: string[]
): Promise<Map<string, Set<number>>> {
    const out = new Map<string, Set<number>>();
    if (targets.length === 0) return out;

    const ledgers = await api.query.staking.ledger.multi(targets);
    targets.forEach((t, i) => {
        const ledger = (ledgers[i] as any)?.toJSON?.() ?? {};
        // pre-upgrade uses ledger.claimedRewards; post-upgrade exposes ledger.legacyClaimedRewards
        const legacyList: number[] = (ledger.legacyClaimedRewards ?? ledger.claimedRewards ?? []) as number[];
        out.set(t, new Set(legacyList));
    });

    return out;
}

// helper function to collect unpaid eras with details
async function collectUnpaidByTarget(
    api: ApiPromise,
    targets: string[],
    activeEra: number
): Promise<Map<string, Map<number, UnpaidEraReward>>> {
    const result = new Map<string, Map<number, UnpaidEraReward>>();
    if (targets.length === 0) return result;

    const supportsPaged = supportsPagedRewards(api);
    const legacyByTarget = await preloadLegacyClaims(api, targets);

    for (let i = 1; i <= MAX_ERA; i++) {
        let era = activeEra - i;
        if (era < 0) break;

        // era reward points
        const eraPointsAny = await api.query.staking.erasRewardPoints(era);
        const eraPointsJson = eraPointsAny.toJSON() as any;
        const individual: Record<string, number | string> = eraPointsJson?.individual || {};

        // only consider targets that actually earned points in this era
        const targetsWithPoints = targets.filter((t) => individual[t] !== undefined);
        if (targetsWithPoints.length === 0) continue;

        if (supportsPaged) {
            // post-upgrade path
            const keys = targetsWithPoints.map((t) => [era, t] as [number, string]);
            const [claimedVecs, overviews] = await Promise.all([
                (api.query.staking as any).claimedRewards.multi(keys),
                (api.query.staking as any).erasStakersOverview.multi(keys),
            ]);

            targetsWithPoints.forEach((t, idx) => {
                const claimedPages: number[] = ((claimedVecs[idx] as any)?.toJSON?.() ?? []) as number[];
                const ov: any = overviews[idx];

                let fullyClaimed = false;
                let totalPages: number | null = null;
                let pagesToClaim = 0;

                if (ov && ov.isSome) {
                    const pageCount = ov.unwrap().pageCount.toNumber();
                    const needed = Math.max(pageCount, 1);
                    fullyClaimed = claimedPages.length >= needed;
                    pagesToClaim = Math.max(needed - claimedPages.length, 0);
                    totalPages = pageCount;
                } else {
                    // pre-upgrade era on a paged runtime: paid if any page recorded or legacy says claimed, otherwise false
                    const legacy = legacyByTarget.get(t);
                    if (claimedPages.length > 0 || legacy?.has(era)) {
                        fullyClaimed = true;
                        totalPages = 1;
                        pagesToClaim = 0;
                    } else {
                        fullyClaimed = false;
                        totalPages = 1;
                        pagesToClaim = 1;
                    }
                }

                if (!fullyClaimed) {
                    const raw = individual[t] as any;
                    const points = typeof raw === 'string' ? Number(raw) : Number(raw ?? 0);

                    let perTarget = result.get(t);
                    if (!perTarget) {
                        perTarget = new Map<number, UnpaidEraReward>();
                        result.set(t, perTarget);
                    }
                    perTarget.set(era, {
                        era,
                        points,
                        claimedPages,
                        totalPages,
                        pagesToClaim,
                        fullyClaimed
                    });
                }
            });
        } else {
            // pre-upgrade path (no paged rewards available in runtime)
            targetsWithPoints.forEach((t) => {
                const legacy = legacyByTarget.get(t);
                const wasClaimed = legacy?.has(era) ?? false;

                if (!wasClaimed) {
                    const raw = individual[t] as any;
                    const points = typeof raw === 'string' ? Number(raw) : Number(raw ?? 0);

                    let perTarget = result.get(t);
                    if (!perTarget) {
                        perTarget = new Map<number, UnpaidEraReward>();
                        result.set(t, perTarget);
                    }
                    perTarget.set(era, {
                        era,
                        points,
                        claimedPages: [],
                        totalPages: 1,
                        pagesToClaim: 1,
                        fullyClaimed: false
                    });
                }
            });
        }
    }

    return result;
}

// function for checking a single validator's unpaid rewards
export async function getValidatorUnpaidRewards(
    api: ApiPromise,
    validatorStash: string,
    activeEra: number
): Promise<UnpaidEraReward[]> {
    const detailed = await collectUnpaidByTarget(api, [validatorStash], activeEra);
    const byEra = detailed.get(validatorStash);
    const arr = byEra ? Array.from(byEra.values()) : [];
    arr.sort((a, b) => a.era - b.era);
    return arr;
}
