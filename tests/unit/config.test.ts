import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { parse, stringify } from 'yaml';
import { loadRules } from '../../src/config.ts';
import { parseFlop } from '../../src/units.ts';

const RULES_PATH = fileURLToPath(new URL('../../config/rules.yaml', import.meta.url));

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'rules-test-'));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Doc = Record<string, any>;

/** Load the real rules file, change it with `edit`, write it to a temp file and load that. */
function loadEdited(edit: (doc: Doc) => void) {
  const doc = parse(readFileSync(RULES_PATH, 'utf8')) as Doc;
  edit(doc);
  const file = join(dir, `rules-${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, stringify(doc));
  return loadRules(file);
}

function rejectsNaming(field: string, edit: (doc: Doc) => void): void {
  assert.throws(() => loadEdited(edit), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    return true;
  });
}

describe('config/rules.yaml', () => {
  const rules = loadRules(RULES_PATH);

  it('loads at the first rule version', () => {
    assert.equal(rules.version, '2026-12-01.1');
  });

  it('holds the chain facts', () => {
    assert.equal(rules.genesis, '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800');
    assert.equal(rules.voucherAsset, '0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee');
    assert.equal(rules.rpc, 'wss://testnet.flop.network');
    assert.equal(rules.explorer, 'https://testnet.flopscan.io/api');
  });

  it('parses FLOP strings to planck', () => {
    assert.equal(rules.faucet.grant, parseFlop('10'));
    assert.equal(rules.faucet.windowHours, 24);
    assert.equal(rules.estimate.carryAllowance, parseFlop('11'));
    assert.equal(rules.estimate.bufferPct, 10);
    assert.equal(rules.estimate.bufferFlat, parseFlop('2'));
    assert.equal(rules.loops.dust, parseFlop('0.4'));
    assert.equal(rules.loops.maxIntermediates, 1);
    assert.equal(rules.links.minTransfer, parseFlop('0.4'));
    assert.equal(rules.links.hubDegree, 20);
    assert.deepEqual(rules.hubs, { maxTransactions: 2000, maxCounterparties: 500 });
    assert.equal(rules.staleAfterHours, 13);
  });

  it('sets the activation time and a non-negative integer block', () => {
    assert.equal(Date.parse(rules.activation.at), Date.parse('2026-11-30T06:51:13Z'));
    assert.ok(Number.isInteger(rules.activation.block) && rules.activation.block >= 0);
  });

  it('records how the activation-block balances are read', () => {
    assert.ok(rules.carryMethod === 'state' || rules.carryMethod === 'explorer', `carryMethod is ${rules.carryMethod}`);
  });

  it('lists the on-chain events that show FLOP acting on a wallet, as section.method names', () => {
    const events = rules.takedownEvents;
    assert.ok(Array.isArray(events) && events.length > 0, 'takedownEvents is a non-empty list');
    for (const name of events) assert.match(name, /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/, name);
    assert.equal(new Set(events).size, events.length, 'no event is listed twice');
    for (const name of ['minerSlashing.MinerSlashed', 'flopPoui.MinerSlashed', 'minerStaking.SponsorUnbondingStarted']) {
      assert.ok(events.includes(name), `${name} is watched`);
    }
  });

  it('sets the drain threshold: a fall of at least pct percent and at least minFlop', () => {
    const threshold = rules.drainThreshold;
    assert.ok(threshold !== undefined, 'drainThreshold is set');
    assert.ok(Number.isInteger(threshold.pct) && threshold.pct >= 1 && threshold.pct <= 100, `pct is ${threshold.pct}`);
    assert.ok(threshold.minFlop > 0n);
  });

  it('describes the sponsorship events as watched and possibly routine, not as FLOP acting', () => {
    const header = readFileSync(RULES_PATH, 'utf8').split('takedownEvents:')[0] ?? '';
    const [slashes = '', sponsorship = ''] = header.split('Sponsorship changes');
    assert.match(slashes, /show FLOP acting/);
    assert.doesNotMatch(slashes, /SponsorUnbondingStarted|SponsorRefunded/);
    assert.match(sponsorship, /watched but not proof that FLOP acted/);
    assert.match(sponsorship, /may be routine/);
    assert.match(sponsorship, /SponsorUnbondingStarted/);
    assert.match(sponsorship, /SponsorRefunded/);
  });

  it('keeps the default drain threshold of 50% and 10 FLOP, as the probe found no ordinary falls', () => {
    assert.deepEqual(rules.drainThreshold, { pct: 50, minFlop: parseFlop('10') });
  });

  it('lists the faucet and miner sponsors as system accounts', () => {
    const byAddress = new Map(rules.systemAccounts.map((a) => [a.address, a.label]));
    assert.equal(byAddress.get('5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw'), 'faucet');
    assert.equal(byAddress.get('5HiY9VZSx9N8kYmj7GDCsrzERUjKJYErJpGJGyxwDqBvk5id'), 'miner sponsor');
    assert.equal(byAddress.get('5G9xKgFMTR4177okRPGYUFy1B9j8L55oW8rs8pABApJY3nyN'), 'miner sponsor');
  });

  it('lists the FLOP programme accounts as system accounts', () => {
    const byAddress = new Map(rules.systemAccounts.map((a) => [a.address, a.label]));
    assert.equal(byAddress.get('5FBjAPdW3uBt5gg7kojtpDKqpnV957h3QKytcCzGpibcK8gG'), 'FLOP labs subsidy');
    assert.equal(byAddress.get('5CgefzUTY2iTSty9qMDfxuVSf1f9aw8Bmvbb3H6ZSwTFPMMZ'), 'FLOP foundation subsidy');
    assert.equal(byAddress.get('5HYaZvzDnVQ7sGP65K3P2cUsxk7M91EC8c4yrw8B7Rj1A6kL'), 'FLOP sudo multisig');
    assert.equal(rules.systemAccounts.filter((a) => a.label === 'faucet').length, 1, 'exactly one faucet, which fundingFor finds by label');
  });

  it('lists the FLOP synthetic-task operator as a system account', () => {
    const byAddress = new Map(rules.systemAccounts.map((a) => [a.address, a.label]));
    assert.equal(byAddress.get('5E1zCVL5CXLoqM2R8ara1ZG96yeMbchNHTeRnKdTgtgVShD3'), 'FLOP synthetic-task operator');
  });

  it('gives every source a url and a non-empty quote', () => {
    const entries = Object.entries(rules.sources);
    assert.ok(entries.length >= 4);
    for (const [key, source] of entries) {
      assert.match(source.url, /^https:\/\//, `${key} url`);
      assert.ok(source.quote.trim().length > 0, `${key} quote`);
    }
  });

  it('cites the faucet, independent-demand and common-control rules', () => {
    assert.equal(rules.sources.faucet?.url, 'https://flop.network/llms.txt');
    assert.match(rules.sources.faucet?.quote ?? '', /up to 10 FLOP per wallet in a rolling 24 hours/);
    assert.equal(rules.sources.independentDemand?.url, 'https://flop.finance/testnet/');
    assert.match(rules.sources.independentDemand?.quote ?? '', /under common control/);
    assert.equal(rules.sources.commonControl?.url, 'https://flop.finance/testnet/');
    assert.match(rules.sources.commonControl?.quote ?? '', /scored as a single participant/);
  });

  it('quotes the on-chain activation event, matching the activation block and time', () => {
    const { activation, sources } = rules;
    assert.equal(sources.activation?.url, `https://testnet.flopscan.io/blocks/${activation.block}`);
    assert.match(sources.activation?.quote ?? '', /campaign\.Activated/);
    assert.ok(sources.activation?.quote.includes(`block ${activation.block}`));
    assert.ok(sources.activation?.quote.includes(activation.at));
    assert.match(sources.voucherAsset?.quote ?? '', /assets\.ForceCreated/);
    assert.ok(sources.voucherAsset?.quote.includes(`block ${activation.block}`));
    assert.match(sources.voucherAsset?.quote ?? '', /minted/);
  });

  it('backs each "source:" value with a quote that contains it', () => {
    assert.ok(rules.sources.genesis?.quote.includes(rules.genesis));
    assert.ok(rules.sources.rpc?.quote.includes(rules.rpc));
    assert.ok(rules.sources.voucherAsset?.quote.includes(rules.voucherAsset));
  });

  it('keeps accusatory words out of the file', () => {
    // Spelled in pieces so this file does not itself contain the words it forbids.
    const banned = new RegExp(['che' + 'at', 'fra' + 'ud', 'sc' + 'am'].join('|'), 'i');
    assert.doesNotMatch(readFileSync(RULES_PATH, 'utf8'), banned);
  });
});

describe('loadRules validation', () => {
  it('throws when version is missing', () => {
    rejectsNaming('version', (doc) => {
      delete doc.version;
    });
  });

  it('throws when version is empty', () => {
    rejectsNaming('version', (doc) => {
      doc.version = '  ';
    });
  });

  it('throws on a file that is not a mapping', () => {
    const file = join(dir, 'list.yaml');
    writeFileSync(file, '- a\n- b\n');
    assert.throws(() => loadRules(file), /rules/i);
  });

  it('throws when the file does not exist', () => {
    assert.throws(() => loadRules(join(dir, 'missing.yaml')));
  });

  for (const field of ['genesis', 'rpc', 'explorer', 'voucherAsset', 'activation', 'faucet', 'estimate', 'loops', 'links', 'hubs', 'systemAccounts', 'staleAfterHours', 'sources']) {
    it(`throws when ${field} is missing`, () => {
      rejectsNaming(field, (doc) => {
        delete doc[field];
      });
    });
  }

  it('throws on a hubs.maxTransactions that is not a whole number of at least 1, naming the field', () => {
    for (const bad of [0, -5, 1.5, '2000']) {
      rejectsNaming('hubs.maxTransactions', (doc) => {
        doc.hubs.maxTransactions = bad;
      });
    }
  });

  it('throws on a bad FLOP amount, naming the field', () => {
    rejectsNaming('faucet.grant', (doc) => {
      doc.faucet.grant = '10 FLOP';
    });
    rejectsNaming('loops.dust', (doc) => {
      doc.loops.dust = 0.4; // a number, not a quoted string
    });
    rejectsNaming('estimate.bufferFlat', (doc) => {
      doc.estimate.bufferFlat = '-2';
    });
  });

  it('throws when bufferPct is not a non-negative integer', () => {
    rejectsNaming('estimate.bufferPct', (doc) => {
      doc.estimate.bufferPct = 10.5;
    });
    rejectsNaming('estimate.bufferPct', (doc) => {
      doc.estimate.bufferPct = '10';
    });
    rejectsNaming('estimate.bufferPct', (doc) => {
      doc.estimate.bufferPct = -1;
    });
  });

  it('throws when activation.at is not a date', () => {
    rejectsNaming('activation.at', (doc) => {
      doc.activation.at = 'yesterday';
    });
    rejectsNaming('activation.at', (doc) => {
      doc.activation.at = '2026-13-45T00:00:00Z';
    });
  });

  it('throws when activation.block is not a non-negative integer', () => {
    rejectsNaming('activation.block', (doc) => {
      doc.activation.block = -1;
    });
    rejectsNaming('activation.block', (doc) => {
      doc.activation.block = 1.5;
    });
    rejectsNaming('activation.block', (doc) => {
      doc.activation.block = '521000';
    });
  });

  it('throws when a window or count is not positive', () => {
    rejectsNaming('faucet.windowHours', (doc) => {
      doc.faucet.windowHours = 0;
    });
    rejectsNaming('links.hubDegree', (doc) => {
      doc.links.hubDegree = 0;
    });
    rejectsNaming('staleAfterHours', (doc) => {
      doc.staleAfterHours = -2;
    });
    rejectsNaming('loops.maxIntermediates', (doc) => {
      doc.loops.maxIntermediates = -1;
    });
  });

  it('throws on a malformed hash, endpoint or address', () => {
    rejectsNaming('genesis', (doc) => {
      doc.genesis = '0x1234';
    });
    rejectsNaming('voucherAsset', (doc) => {
      doc.voucherAsset = 'not-hex';
    });
    rejectsNaming('rpc', (doc) => {
      doc.rpc = 'https://testnet.flop.network';
    });
    rejectsNaming('explorer', (doc) => {
      doc.explorer = 'testnet.flopscan.io/api';
    });
    rejectsNaming('systemAccounts[0].address', (doc) => {
      doc.systemAccounts[0].address = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtX';
    });
    rejectsNaming('systemAccounts[0].label', (doc) => {
      doc.systemAccounts[0].label = '';
    });
  });

  it('rejects a system account that is valid SS58 but not in the prefix-42 form', () => {
    const faucet = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';
    const prefix0 = encodeAddress(decodeAddress(faucet), 0);
    assert.notEqual(prefix0, faucet);
    assert.doesNotThrow(() => decodeAddress(prefix0)); // a valid address, only the wrong form
    rejectsNaming('systemAccounts[0].address', (doc) => {
      doc.systemAccounts[0].address = prefix0;
    });
  });

  it('throws when a source lacks a url or a quote', () => {
    rejectsNaming('sources.faucet.url', (doc) => {
      delete doc.sources.faucet.url;
    });
    rejectsNaming('sources.faucet.quote', (doc) => {
      doc.sources.faucet.quote = '';
    });
    rejectsNaming('sources.faucet.quote', (doc) => {
      delete doc.sources.faucet.quote;
    });
    rejectsNaming('sources.faucet.quote', (doc) => {
      doc.sources.faucet.quote = '   ';
    });
  });

  it('allows carryMethod to be absent, and to be "state" or "explorer"', () => {
    assert.equal(
      loadEdited((doc) => {
        delete doc.carryMethod;
      }).carryMethod,
      undefined,
    );
    for (const method of ['state', 'explorer'] as const) {
      assert.equal(
        loadEdited((doc) => {
          doc.carryMethod = method;
        }).carryMethod,
        method,
      );
    }
  });

  it('throws when carryMethod is anything else, naming the field', () => {
    for (const bad of ['rpc', 'State', '', null, 1, true, ['state']]) {
      rejectsNaming('carryMethod', (doc) => {
        doc.carryMethod = bad;
      });
    }
  });

  it('allows takedownEvents and drainThreshold to be absent', () => {
    const rules = loadEdited((doc) => {
      delete doc.takedownEvents;
      delete doc.drainThreshold;
    });
    assert.equal(rules.takedownEvents, undefined);
    assert.equal(rules.drainThreshold, undefined);
  });

  it('reads takedownEvents as a list, and drainThreshold with minFlop in planck', () => {
    const rules = loadEdited((doc) => {
      doc.takedownEvents = ['balances.Slashed', 'assets.Burned'];
      doc.drainThreshold = { pct: 75, minFlop: '12.5' };
    });
    assert.deepEqual(rules.takedownEvents, ['balances.Slashed', 'assets.Burned']);
    assert.deepEqual(rules.drainThreshold, { pct: 75, minFlop: parseFlop('12.5') });
    assert.deepEqual(
      loadEdited((doc) => {
        doc.takedownEvents = [];
      }).takedownEvents,
      [],
    );
  });

  it('throws when takedownEvents is not a list of section.method names, naming the field', () => {
    for (const bad of ['balances.Slashed', {}, null, 1, [1], [''], ['Slashed'], ['balances.'], ['.Slashed'], ['a.b.c'], ['balances Slashed'], ['balances.Slashed', 'balances.Slashed']]) {
      rejectsNaming('takedownEvents', (doc) => {
        doc.takedownEvents = bad;
      });
    }
  });

  it('throws when drainThreshold is not { pct, minFlop } with a percentage and a FLOP string, naming the field', () => {
    rejectsNaming('drainThreshold', (doc) => {
      doc.drainThreshold = 50;
    });
    rejectsNaming('drainThreshold', (doc) => {
      doc.drainThreshold = null;
    });
    for (const bad of [0, 101, 50.5, '50', -1, null]) {
      rejectsNaming('drainThreshold.pct', (doc) => {
        doc.drainThreshold = { pct: bad, minFlop: '10' };
      });
    }
    rejectsNaming('drainThreshold.pct', (doc) => {
      doc.drainThreshold = { minFlop: '10' };
    });
    for (const bad of [10, '10 FLOP', '-1', '', undefined]) {
      rejectsNaming('drainThreshold.minFlop', (doc) => {
        doc.drainThreshold = { pct: 50, minFlop: bad };
      });
    }
  });

  it('ignores fields it does not know, so later rules can add them', () => {
    const rules = loadEdited((doc) => {
      doc.somethingNew = { a: 1 };
    });
    assert.equal(rules.version, '2026-12-01.1');
  });
});
