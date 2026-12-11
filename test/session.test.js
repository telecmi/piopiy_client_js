import Session from '../src/session.js';

jest.mock('../src/stats', () => jest.fn().mockImplementation(() => ({ getStats: jest.fn() })));

// An incoming INVITE as JsSIP hands it over, with the given SIP headers.
const incoming = (headers) => ({
  session: {},
  originator: 'remote',
  request: {
    from: { _display_name: '919800001234' },
    call_id: 'sip-call-id',
    getHeader: (name) => headers[name],
  },
});

// The inComingCall payload the app gets for a call with these headers.
const ring = (headers) => {
  const session = new Session();
  session.initSession = jest.fn(); // the call's media and events are not under test here
  const client = { emit: jest.fn() };
  session.invite(incoming(headers), client);
  return client.emit.mock.calls.find(([name]) => name === 'inComingCall')[1];
};

describe('inComingCall payload', () => {
  test('a call an AI agent passed on carries its note as ai_summary', () => {
    const payload = ring({ 'X-AI-Summary': 'The caller wants a US number. Caller 919800001234', 'X-Call-ID': 'u1' });
    expect(payload.ai_summary).toBe('The caller wants a US number. Caller 919800001234');
    expect(payload.call_id).toBe('u1');
  });

  test('other calls have no ai_summary, and their payload is unchanged', () => {
    const payload = ring({ 'X-Team-Name': 'Support', 'X-Transfer': 'true' });
    expect(payload).toEqual({ from: '919800001234', team_name: 'Support', transfer: true, call_id: 'sip-call-id' });
  });
});
