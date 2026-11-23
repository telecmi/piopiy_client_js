// Automatic device push-token registration — React Native build.
//
// Removes the boilerplate every app used to write: fetch the device push token,
// register it with TeleCMI, and re-register when the OS rotates it. Enabled by
// default (`autoPushToken`), and fully inert when the push libraries are not
// installed — apps that manage tokens themselves keep using registerToken().
//
// iOS uses react-native-voip-push-notification (ships with the SDK).
// Android FCM uses @react-native-firebase/messaging — installed BY THE APP
// (its own Firebase project: its google-services.json, gradle plugin and
// version choice; the Android guide lists the exact steps). The SDK detects
// it automatically when present and degrades with a clear log when absent.

import { Platform } from 'react-native';
import { getPushRouter } from './pushRouter';

// A queued invite older than this is held before ringing, so a cancel that
// arrives in the same reconnect burst can suppress it. Fresh invites are not
// held. Keep the hold short: it delays every queued ring by this much.
const INVITE_HOLD_MS = 1500;
const QUEUED_AFTER_S = 3;

const dbg = ( ...args ) => {
    try {
        const g = ( typeof globalThis !== 'undefined' ) ? globalThis : null;
        if ( g && typeof g.__piopiyLog === 'function' ) {
            g.__piopiyLog( '[push] ' + args.map( ( a ) => ( typeof a === 'string' ? a : JSON.stringify( a ) ) ).join( ' ' ) );
        }
    } catch { /* ignore */ }
};

// iOS VoIP push. Loaded eagerly (safe on both platforms — it has no Firebase
// dependency), but only USED on iOS.
let VoipPush = null;
try {
    const mod = require( 'react-native-voip-push-notification' );
    VoipPush = mod && ( mod.default || mod );
} catch {
    VoipPush = null;
}

// Android FCM. The app installs @react-native-firebase/app + /messaging (its
// own Firebase project — see the Android setup guide); the SDK picks it up
// automatically. The require is guarded, so apps WITHOUT Firebase (iOS-only)
// still bundle — Metro treats a try/catch-wrapped require of an uninstalled
// package as optional (verified empirically on RN 0.76, dev and release, both
// platforms; the publish gate re-proves it on every release).
// Returns a version-agnostic adapter over @react-native-firebase/messaging:
// v25 and earlier expose a callable namespaced factory (messaging().getToken());
// v26+ removed it in favour of the modular API (getToken(getMessaging())).
// Calling the old style on v26 throws "Object is not a function" — the SDK
// speaks both so apps can install whichever RNFirebase their RN version wants.
function loadMessaging() {
    if ( Platform.OS !== 'android' ) return null;
    let mod;
    try {
        mod = require( '@react-native-firebase/messaging' );
    } catch {
        dbg( 'Android push needs Firebase: npm install @react-native-firebase/app @react-native-firebase/messaging — see the Android setup guide.' );
        return null;
    }
    try {
        const ns = mod && ( mod.default || mod );
        if ( typeof ns === 'function' ) {
            // namespaced API (≤ v25)
            const m = ns();
            return {
                getToken: () => m.getToken(),
                onTokenRefresh: ( cb ) => m.onTokenRefresh( cb ),
                onMessage: ( cb ) => m.onMessage( cb ),
                setBackgroundMessageHandler: ( cb ) => m.setBackgroundMessageHandler( cb ),
            };
        }
        // modular API (v26+)
        const { getMessaging, getToken, onTokenRefresh, onMessage, setBackgroundMessageHandler } = mod;
        if ( typeof getMessaging !== 'function' ) {
            dbg( 'unrecognized @react-native-firebase/messaging API shape — token disabled' );
            return null;
        }
        const m = getMessaging();
        return {
            getToken: () => getToken( m ),
            onTokenRefresh: ( cb ) => onTokenRefresh( m, cb ),
            onMessage: ( cb ) => onMessage( m, cb ),
            setBackgroundMessageHandler: ( cb ) => setBackgroundMessageHandler( m, cb ),
        };
    } catch ( e ) {
        dbg( 'firebase messaging init failed —', e && e.message );
        return null;
    }
}

export default class PushTokenManager {

    constructor( piopiy ) {
        this.piopiy = piopiy;
        this.started = false;
        this.lastToken = null;    // last token SENT to the backend (dedupe)
        this.deviceToken = null;  // current device token, survives logout
        this.provider = null;
        this.platform = null;
        this.cleanups = [];
        this.lastResponse = null; // last /push/register response (diagnostics)
        this.tokenRequestedAt = null;
        this.tokenError = null;   // last FCM/APNs token-fetch error, if any
    }

    /**
     * Snapshot of the push-token state — for diagnostics/support. Answers the
     * first question when a device doesn't ring: did the OS ever issue a token,
     * and was it accepted by the backend? Whatever is null/false here is the
     * layer to fix (GMS/Firebase, capability, network, or the backend call).
     */
    getInfo() {
        return {
            platform: this.platform,
            provider: this.provider,
            // OS issued a device token?
            hasDeviceToken: !!this.deviceToken,
            deviceToken: this.deviceToken ? String( this.deviceToken ).slice( 0, 12 ) + '…' : null,
            // Backend accepted it (200)?
            registered: !!( this.lastResponse && this.lastResponse.code === 200 ),
            lastResponse: this.lastResponse || null,
            // Populated only when getToken()/PushKit failed (e.g. no GMS).
            tokenError: this.tokenError || null,
            watching: this.started,
        };
    }

    /** Begin watching for the device push token. Idempotent. */
    start() {
        if ( this.started ) return true;
        this.started = true;

        // logout() unregisters the token server-side — correct, the user asked
        // to stop being reachable. But the OS will NOT re-emit the token event
        // on the next sign-in (iOS fires 'register' only once per launch), so
        // without this hook a logout→login cycle leaves the device silently
        // unreachable: nothing re-registers, and offline calls 404 at the SBC.
        // Clear the dedupe on logout and re-send the kept device token on login.
        this.piopiy.on( 'logout', () => {
            this.lastToken = null;
        } );
        this.piopiy.on( 'login', () => {
            // Register on sign-in unless this exact token was actually SENT
            // (piopiy._pushToken is set only when the POST goes out with auth).
            // Checking "seen" state instead of "sent" state silently skipped
            // the retry when a fresh install's queued first registration was
            // lost — the token then only registered after a sign-out/sign-in.
            const sent = this.piopiy._pushToken;
            if ( this.deviceToken && sent !== this.deviceToken ) {
                dbg( 'auto push token: (re)registering after sign-in' );
                this.lastToken = null;
                this._onToken( this.deviceToken, this.provider, this.platform );
            }
        } );

        // Visibility for the silent failure modes: if the OS hasn't issued a
        // token shortly after start, say so — a missing Push Notifications
        // capability or blocked APNs connectivity otherwise shows NOTHING.
        setTimeout( () => {
            if ( !this.deviceToken ) {
                dbg( 'no device push token after 10s — check the Push Notifications capability (iOS), google-services.json (Android), and network' );
            }
        }, 10000 );

        // Cross-SDK routing: this SDK owns the voice payload types. Typeless
        // payloads are legacy voice invites, so we're also the default route.
        getPushRouter().register(
            [ 'incoming_call', 'cancel_call' ],
            ( data ) => this._handleOwnPush( data ),
            { isDefault: true }
        );

        // Only ONE SDK may install the OS push listeners (iOS PushKit keeps a
        // single listener per event and drops the previous one; Android allows
        // one background handler). The loser still receives its payload types
        // through the router's dispatch, and the device token through onToken.
        if ( !getPushRouter().claimOS( 'piopiy' ) ) {
            dbg( 'auto push token: another TeleCMI SDK owns the OS push APIs — receiving via the shared router' );
            getPushRouter().onToken( ( info ) => {
                // fromRouter: do NOT publish it back (that would loop).
                if ( info && info.token ) this._onToken( info.token, info.provider, info.platform, true );
            } );
            return true;
        }

        if ( Platform.OS === 'ios' ) return this._startIOS();
        if ( Platform.OS === 'android' ) return this._startAndroid();
        dbg( 'auto push token: unsupported platform', Platform.OS );
        return false;
    }

    /** Stop watching. Does NOT unregister the token — that is the app's call. */
    stop() {
        this.cleanups.forEach( ( fn ) => { try { fn(); } catch { /* ignore */ } } );
        this.cleanups = [];
        this.started = false;
    }

    _startIOS() {
        if ( !VoipPush ) {
            dbg( 'auto push token: react-native-voip-push-notification not installed — skipping' );
            return false;
        }
        try {
            VoipPush.addEventListener( 'register', ( token ) => this._onToken( token, 'apns', 'ios' ) );
            // Incoming call pushes are forwarded to the SDK HERE — the app
            // writes no push-handling code and never imports the push library.
            VoipPush.addEventListener( 'notification', ( payload ) => this._onPush( payload ) );
            // Events issued before JS booted are replayed here on cold launch.
            VoipPush.addEventListener( 'didLoadWithEvents', ( events ) => {
                ( events || [] ).forEach( ( evt ) => {
                    if ( evt && evt.name === 'RNVoipPushRemoteNotificationsRegisteredEvent' ) {
                        this._onToken( evt.data, 'apns', 'ios' );
                    }
                    if ( evt && evt.name === 'RNVoipPushRemoteNotificationReceivedEvent' ) {
                        this._onPush( evt.data );
                    }
                } );
            } );
            VoipPush.registerVoipToken();
            this.cleanups.push( () => {
                try { VoipPush.removeEventListener( 'register' ); } catch { /* ignore */ }
                try { VoipPush.removeEventListener( 'notification' ); } catch { /* ignore */ }
                try { VoipPush.removeEventListener( 'didLoadWithEvents' ); } catch { /* ignore */ }
            } );
            dbg( 'auto push token: watching for the iOS VoIP token' );
            return true;
        } catch ( e ) {
            dbg( 'auto push token: iOS setup failed —', e && e.message );
            return false;
        }
    }

    _startAndroid() {
        const messaging = loadMessaging();
        if ( !messaging ) {
            dbg( 'auto push token: @react-native-firebase/messaging not installed — skipping' );
            return false;
        }
        try {
            // Throws "No Firebase App '[DEFAULT]'" when google-services.json is
            // missing — caught so a misconfigured app degrades instead of crashing.
            messaging
                .getToken()
                .then( ( token ) => { this.tokenError = null; this._onToken( token, 'fcm', 'android' ); } )
                .catch( ( e ) => {
                    this.tokenError = ( e && e.message ) || String( e );
                    dbg( 'auto push token: FCM getToken failed —', e && e.message );
                } );

            const unsubscribe = messaging.onTokenRefresh( ( token ) => this._onToken( token, 'fcm', 'android' ) );
            if ( typeof unsubscribe === 'function' ) this.cleanups.push( unsubscribe );

            // Foreground call pushes forwarded to the SDK here — the app never
            // imports the push library.
            const offMessage = messaging.onMessage( ( msg ) => this._onPush( msg ) );
            if ( typeof offMessage === 'function' ) this.cleanups.push( offMessage );

            // Background/killed wake-ups too — registered HERE so apps write
            // nothing in index.js. Android allows ONE FCM background handler
            // per app; an app that manages its own sets
            // { autoBackgroundPush: false } and forwards call pushes to
            // piopiy.handleIncomingPush() from its handler.
            if ( this.piopiy.piopiyOption.autoBackgroundPush !== false ) {
                this.registerHeadlessHandler();
            }

            dbg( 'auto push token: watching for the Android FCM token' );
            return true;
        } catch ( e ) {
            dbg( 'auto push token: Android setup failed —', e && e.message );
            return false;
        }
    }

    /**
     * Android: handle call pushes that wake the app from BACKGROUND or KILLED
     * state. Must be called from the app's index.js (module scope — before
     * component registration), because the OS runs that file headlessly to
     * deliver the push. iOS needs nothing here (wake-ups arrive via PushKit,
     * handled natively), so this is a safe no-op there.
     */
    registerHeadlessHandler() {
        if ( Platform.OS !== 'android' ) return false;
        if ( this._headlessRegistered ) return true;   // idempotent — auto + manual can both call
        const messaging = loadMessaging();
        if ( !messaging ) {
            dbg( 'headless push: @react-native-firebase/messaging unavailable — skipping' );
            return false;
        }
        try {
            messaging.setBackgroundMessageHandler( async ( msg ) => this._onPush( msg ) );
            this._headlessRegistered = true;
            dbg( 'headless push: Android background handler registered' );
            return true;
        } catch ( e ) {
            dbg( 'headless push: setup failed —', e && e.message );
            return false;
        }
    }

    // A push arrived (any platform, any app state) — normalize the payload
    // shape and DISPATCH THROUGH THE ROUTER: voice payloads come back to this
    // SDK; other TeleCMI SDKs in the same app (e.g. @telecmi/connle-video)
    // receive their own types; unclaimed payloads reach the app's callback.
    // Returns a promise that settles after the dispatch. The background
    // handler must await it: a held invite is dispatched by a timer, and if the
    // handler returned first, the OS can end the headless task and drop it.
    async _onPush( raw ) {
        try {
            const data = ( raw && ( raw.data ?? raw ) ) || null;
            if ( !data || typeof data !== 'object' ) return;
            if ( this._isStaleRing( raw, data ) ) return;
            // A queued invite (the device was offline, so FCM delivers it in
            // a burst on reconnect) often arrives together with its cancel.
            // Hold it briefly: if the cancel lands first, the invite is dropped
            // by handleIncomingPush() and the ring never shows. Fresh invites
            // ring immediately.
            if ( this._shouldHoldInvite( raw, data ) ) {
                dbg( 'queued invite held ' + INVITE_HOLD_MS + 'ms for a possible cancel — uuid ' + ( data.uuid || '-' ) );
                await new Promise( ( resolve ) => setTimeout( resolve, INVITE_HOLD_MS ) );
            }
            getPushRouter().dispatch( data );
        } catch ( e ) {
            dbg( 'push dispatch failed —', e && e.message );
        }
    }

    // FCM redelivers undelivered data pushes for DAYS (process killed
    // mid-call, device briefly offline) — a redelivered invite rings a call
    // that is long dead: the user answers into an empty room. Drop invites
    // older than the ring window. Cancels always pass (a late cancel still
    // correctly dismisses a stale ring), and payloads without a timestamp
    // (iOS PushKit) ring normally — APNs pushes expire server-side instead.
    _isStaleRing( raw, data ) {
        const type = data.type || 'incoming_call';   // typeless = legacy invite
        if ( type !== 'incoming_call' ) return false;
        const sent = ( raw && typeof raw.sentTime === 'number' ) ? raw.sentTime : 0;
        if ( !sent ) return false;
        const age = ( Date.now() - sent ) / 1000;
        if ( age <= 45 ) return false;
        dbg( 'stale call push dropped (' + Math.round( age ) + 's old) — uuid ' + ( data.uuid || '-' ) );
        return true;
    }

    // True for an invite that FCM held while the device was offline: its
    // sentTime is well behind now. Cancels and payloads without sentTime are
    // never held.
    _shouldHoldInvite( raw, data ) {
        const type = data.type || 'incoming_call';
        if ( type !== 'incoming_call' ) return false;
        const sent = ( raw && typeof raw.sentTime === 'number' ) ? raw.sentTime : 0;
        if ( !sent ) return false;
        return ( Date.now() - sent ) / 1000 > QUEUED_AFTER_S;
    }

    // The router routed a voice payload back to us.
    _handleOwnPush( data ) {
        try {
            // Claim this call's uuid on the shared router: native answer/end
            // events are broadcast to every co-resident TeleCMI SDK, and the
            // owner claim is what stops the video SDK acting on OUR calls.
            const uuid = data && ( data.uuid || data.call_id );
            if ( uuid ) {
                try { getPushRouter().claimCall( uuid, 'piopiy' ); } catch { /* ignore */ }
            }
            this.piopiy.handleIncomingPush( data );
        } catch ( e ) {
            dbg( 'push forward failed —', e && e.message );
        }
    }

    // Register a freshly issued (or rotated) token.
    _onToken( token, provider, platform, fromRouter ) {
        if ( !token || typeof token !== 'string' ) return;
        // Keep the device token (and its provider) across logout, so the next
        // sign-in can re-register without waiting for an OS event that will
        // never come.
        this.deviceToken = token;
        this.provider = provider;
        this.platform = platform;
        // Share with co-resident TeleCMI SDKs (same device = same token).
        // A token that CAME from the router is never republished — that would
        // bounce between subscribers forever.
        if ( !fromRouter ) {
            try { getPushRouter().publishToken( { token, provider, platform } ); } catch { /* ignore */ }
        }
        // The OS re-emits the same token on every launch — only send changes.
        // (An app that also registers manually therefore causes no extra calls.
        // lastToken is cleared on logout, so a re-login sends again.)
        if ( token === this.lastToken ) {
            dbg( 'auto push token: unchanged, skipping re-registration' );
            return;
        }
        this.lastToken = token;
        dbg( 'auto push token: registering', provider, `${String( token ).slice( 0, 10 )}…` );
        // registerToken() queues internally until login completes, so this is
        // safe whenever the token arrives.
        try {
            this.piopiy.registerToken( { provider, token, platform }, ( res ) => {
                this.lastResponse = res;
                dbg( 'auto push token: /push/register response →', res );
            } );
        } catch ( e ) {
            dbg( 'auto push token: registerToken threw —', e && e.message );
        }
    }
}
