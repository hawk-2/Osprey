# LMS client

This package reads LMSpec assignments, announcements, materials, grades and progress through a direct connector or a compatible gateway. It also provides gateway sign-in and refresh helpers.

```ts
import { readAdapter, keepCached, type Snapshot } from '@hawk2/osprey';

// Supply a connector transport that performs a unary LMSpec call.
const records = await readAdapter(unary, { id: 'provider', name: 'School' }, 'UTC');
const next: Snapshot = {
  sources: [{ id: 'provider', name: 'School', ok: true }],
  ...records,
};
const visible = keepCached(previousSnapshot, next);
```

`readAdapter` takes an injected unary transport, a source and a timezone. `readBrowser` uses gRPC-Web and accepts an endpoint, token, source instance and optional fetch implementation. `authorization` builds a connector authorization header from the supplied provider, credential and instance. No school instance or gateway address is built in. `Source` and `Records` describe connector inputs and output.

`toSnapshot`, `localDue`, `assignmentContent`, `readProgress`, `topicGaps` and `optional` map LMSpec records and handle optional connector methods. `MapperSource` and `RawRecords` describe mapper inputs. `allowedRequest` checks the local host and origin rules used by the gateway.

`startSignIn`, `finishSignIn`, `renewSignIn`, `getSnapshot`, `loadSnapshot`, `getAssignment`, `getFile`, `updateAssignmentProgress`, `connectWithRetry`, `isLocalGateway`, `isBlackbaudCallback` and `isGoogleBlock` implement the gateway account protocol. `AccountError`, `AccountFailure`, `Account`, `Blackbaud` and `Progress` describe account state and failures. Fetch is supplied by the caller. `loadSnapshot` waits for the caller to save a rotated renewal before using it. `connectWithRetry` accepts an optional sleep function.

`readSnapshot`, `keepCached`, `withProgress` and `staleSources` normalize snapshots and preserve records from failed sources. The exported snapshot types include `Snapshot`, `SourceStatus`, `AssignmentCapabilities`, `Assignment`, `AssignmentProgress`, `AssignmentGrade`, `Due`, `Announcement` and `Material`.

`singleFlight`, `retryDelay`, `latestSync`, `oldRecordsSince`, `worthRetrying`, `mayTrySilentSignIn`, `signInNeeded` and `nextRefreshDelay` provide refresh coordination and timing. `OLD_AFTER_MS`, `SILENT_SIGN_IN_MS` and `SilentSignInContext` describe timing and eligibility. Callers supply the current time where needed.

`openSignInPopup`, `showSignIn` and `waitForCallback` support a sign-in proxy page. Pass the proxy address to `showSignIn`. Browser, storage and channel dependencies can be supplied to the callback listener.

`assignmentCapabilities`, `assignmentOperation` and `progressValues` implement the gateway's assignment operations over injected provider calls. `readCorvusAssignment` performs direct gRPC-Web assignment reads and progress changes using the supplied endpoint, instance, headers and fetch. `CorvusOptions`, `AssignmentDetail` and `registry` are also exported.

Assignment courses are labeled from their sections. There is no separate course list or calendar event reader. The protobuf descriptor in `schema.generated.mjs` is built from the LMSpec protocol files; run `node tools/schema.mjs ../LMSpec` to refresh it from the pinned descriptor. Set `credentialProfile` in trusted browser configuration for LMSpec 1.1 endpoints, or call `profiledAuthorization(instance, profile, value)` directly. Legacy peers keep the original credential arms.

## Development

Run `bun install` and `bun run test` from this repository. The entry point is `src/index.ts`.
