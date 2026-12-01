import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadRules } from '../../src/config.ts';
import { decodeFixture, type Fixture } from '../../src/explorer/fixture.ts';
import type { Address, Channel, Rules, Transfer } from '../../src/types.ts';

/** Shared by the tests that read the recorded fixtures. Not a test itself: `npm test` only runs `*.test.ts`. */

export const RULES_PATH = fileURLToPath(new URL('../../config/rules.yaml', import.meta.url));
export const FIXTURES = new URL('../fixtures/', import.meta.url);

export const FAUCET = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';
export const SPONSOR = '5HiY9VZSx9N8kYmj7GDCsrzERUjKJYErJpGJGyxwDqBvk5id';

export const HONEST = '5C56EFzpbb9gFBrqsLYoDRtcigSbE26fBqPaS1qQvjddWBvD';

/** Appendix A of docs/design.md: the five top agents, their vouchers on 1 Dec, and the miner each is paired with. */
export const AGENTS = [
  { address: '5CdDHeYSBBEkRAVoZFnpEBseX38UUW25FqboCu2gvUH9LJz1', vouchers: '3121.1', miner: '5HbvZYmEpNZdiJ35vBj7kVGAMqFBMry28sLfY5sUSrXk3P8A' },
  { address: '5GiznKM1LYHMAVzsC9havGuTeiAY7okv9MQdB74uwxZoW9GW', vouchers: '2603.1', miner: '5Fhi3fj1h4fhfLf9NTu3iesAi79F94QCRwBXASb7EdufLeop' },
  { address: '5GWN6J1GHjrqdGPZKBUSjvyZsb1tG1NWjj8nq6xthKBbhHtK', vouchers: '1777.9', miner: '5EvoKKox6oHfSaJmzNFsgGXnSvYL7c1HBiswinxZ4gZpY1ja' },
  { address: '5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY', vouchers: '1195.6', miner: '5GNefLSSb6QjrH2BnV5rcB3Whib2eiQPmqHga7mqzUdotymq' },
  { address: '5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp', vouchers: '596.6', miner: '5Fj8rM47Et2inbumzi5hJPgx59nzypj6mhTqJfybZTNgLA3f' },
];

/** Carry at block 448896 (planck), read from the chain's state on 2026-12-01. */
export const CARRY_AT_ACTIVATION: Record<Address, bigint> = {
  '5CdDHeYSBBEkRAVoZFnpEBseX38UUW25FqboCu2gvUH9LJz1': 124_981_148_321_871_456_230n,
  '5GiznKM1LYHMAVzsC9havGuTeiAY7okv9MQdB74uwxZoW9GW': 133_675_018_192_220_379_820n,
  '5GWN6J1GHjrqdGPZKBUSjvyZsb1tG1NWjj8nq6xthKBbhHtK': 134_487_147_890_935_796_704n,
  '5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY': 120_805_300_081_585_658_650n,
  '5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp': 129_663_640_442_756_806_028n,
};

export function rules(): Rules {
  return loadRules(RULES_PATH);
}

export function load(address: Address): Fixture {
  return decodeFixture(readFileSync(new URL(`${address}.json`, FIXTURES), 'utf8'));
}

/**
 * Every recorded fixture merged into one world. A transfer appears in the fixtures of both ends, and a channel in
 * those of its agent and its miner, so each is kept once, by id. In the fixture world an address is an agent when
 * its own fixture lists at least one channel with it as the agent.
 */
export function fixtureWorld(): { agents: Set<Address>; transfers: Transfer[]; channels: Channel[]; fixtures: Map<Address, Fixture> } {
  const agents = new Set<Address>();
  const fixtures = new Map<Address, Fixture>();
  const transfers = new Map<string, Transfer>();
  const channels = new Map<string, Channel>();
  for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith('.json')).sort()) {
    const fixture = decodeFixture(readFileSync(new URL(file, FIXTURES), 'utf8'));
    fixtures.set(fixture.address, fixture);
    if (fixture.channels.some((channel) => channel.agent === fixture.address)) agents.add(fixture.address);
    for (const transfer of fixture.transfers) transfers.set(transfer.id, transfer);
    for (const channel of fixture.channels) channels.set(channel.id, channel);
  }
  return { agents, transfers: [...transfers.values()], channels: [...channels.values()], fixtures };
}
