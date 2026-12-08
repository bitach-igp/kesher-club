// T-1266: the tab bar shows Card, Club and Pay only while something behind them is on; Home and Help always.
import { describe, expect, it } from 'vitest';
import { visibleTabs } from './navigation.ts';
import type { CapabilityState, ServiceStatus } from './api.ts';

const status = (o: Partial<Record<'card' | 'fx' | 'p2p' | 'payouts' | 'wallet', CapabilityState>> = {}): ServiceStatus => ({ capabilities: { card: 'off', fx: 'off', p2p: 'off', payouts: 'off', wallet: 'off', ...o } });
const keys = (i: Parameters<typeof visibleTabs>[0]) => visibleTabs(i).map((t) => t.key);
const off = { status: status(), features: {}, requestLinkOn: false, inviteOn: false };

describe('visibleTabs', () => {
  it('with everything off, only Home and Help', () => {
    expect(keys(off)).toEqual(['home', 'help']);
  });

  it('Card follows the card capability: ok and degraded keep it, off hides it', () => {
    expect(keys({ ...off, status: status({ card: 'ok' }) })).toEqual(['home', 'card', 'help']);
    expect(keys({ ...off, status: status({ card: 'degraded' }) })).toEqual(['home', 'card', 'help']);
    expect(keys({ ...off, status: status({ wallet: 'ok', fx: 'ok' }) })).toEqual(['home', 'help']);
  });

  it('Pay stays for p2p, the request-link probe or the invite probe, each alone', () => {
    expect(keys({ ...off, status: status({ p2p: 'ok' }) })).toEqual(['home', 'pay', 'help']);
    expect(keys({ ...off, status: status({ p2p: 'degraded' }) })).toEqual(['home', 'pay', 'help']);
    expect(keys({ ...off, requestLinkOn: true })).toEqual(['home', 'pay', 'help']);
    expect(keys({ ...off, inviteOn: true })).toEqual(['home', 'pay', 'help']);
  });

  it('Club shows while any add-on flag is true, and only true counts', () => {
    for (const flag of ['esim.airalo', 'esim.holafly', 'insurance.coverGenius', 'concierge.partner']) {
      expect(keys({ ...off, features: { [flag]: true } })).toEqual(['home', 'club', 'help']);
    }
    expect(keys({ ...off, features: { 'esim.airalo': false, 'phase1.requestLink': true, 'card.virtual': true } })).toEqual(['home', 'help']);
  });

  it('keeps TABS order when everything is on', () => {
    expect(keys({ status: status({ card: 'ok', p2p: 'ok' }), features: { 'esim.airalo': true }, requestLinkOn: true, inviteOn: true })).toEqual(['home', 'card', 'club', 'pay', 'help']);
  });

  it('fails closed: unknown status, missing features and unread probes leave Home and Help', () => {
    expect(keys({ status: undefined, features: undefined, requestLinkOn: false, inviteOn: false })).toEqual(['home', 'help']);
    expect(keys({ status: undefined, features: { 'esim.airalo': true }, requestLinkOn: false, inviteOn: false })).toEqual(['home', 'club', 'help']);
    expect(keys({ status: status({ card: 'ok' }), features: undefined, requestLinkOn: false, inviteOn: false })).toEqual(['home', 'card', 'help']);
  });
});
