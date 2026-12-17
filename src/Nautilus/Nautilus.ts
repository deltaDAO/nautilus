import type { AssetV5 } from '@oceanprotocol/ddo-js'
import {
  type ComputeEnvironment,
  type ComputeResultStream,
  type Config,
  LoggerInstance,
  type LogLevel,
  Nft,
  NftFactory,
  type NodeComputeJob,
  type SearchQuery
} from '@oceanprotocol/lib'
import {
  getAddress,
  isAddress,
  isHexString,
  type Provider,
  type Signer,
  type TransactionReceipt
} from 'ethers'
import type {
  AccessConfig,
  AccessResult,
  ComputeConfig,
  ComputeLogsConfig,
  ComputeResult,
  ComputeResultConfig,
  ComputeStatusConfig,
  FreeComputeConfig,
  PublishedService,
  PublishResponse,
  StopComputeConfig
} from '../@types/index.js'
import type { AssetState } from '../@types/Nautilus.js'
import { access } from '../access/index.js'
import { compute, freeCompute, selectEnvironment } from '../compute/index.js'
import {
  assertResultIndex,
  findResultIndex,
  isJobFinished,
  isOutputPending
} from '../compute/jobs.js'
import {
  getCredentials,
  getLifecycleState,
  getNftAddress,
  getServiceCredentials,
  getServices
} from '../ddo/read.js'
import type { DdoCredentials, SsiPolicyV2Value } from '../ddo/types.js'
import { assertValid } from '../ddo/validate.js'
import type { CredentialProvider } from '../identity/CredentialProvider.js'
import { PolicySessionResolver } from '../identity/PolicySessionResolver.js'
import { isAddressCredential } from '../identity/policy.js'
import type { SessionStore } from '../identity/session.js'
import {
  hasLegacySsiEntries,
  isSsiEntry,
  isSsiPolicyV2Credential,
  type RegoValidationResult,
  regoProblem,
  requiredGaiaXLevel,
  type SsiCapabilities,
  validateSsiPolicyCombination,
  validateSsiPolicyV2Value
} from '../identity/ssi.js'
import { type OperationName, runOperation } from '../log/context.js'
import {
  type DebugOptions,
  debugEnabled,
  debugRaw,
  setDebug
} from '../log/debug.js'
import { fromOceanLogLevel } from '../log/levels.js'
import { configureLogging, type Logger, loggerFor } from '../log/logger.js'
import type { LoggingConfig, LoggingOptions } from '../log/types.js'
import { sanitize, stripControlCharacters } from '../node/messages.js'
import {
  IndexerNonceStuckError,
  isIndexerNonceSignable,
  nodeAcceptsZeroByteNonce,
  OceanNodeClient,
  type WaitForIndexerOptions
} from '../node/OceanNodeClient.js'
import {
  assertDdoFitsDecryptLimit,
  assertDid,
  assertEncryptOption,
  assertWritableState,
  expectedDid,
  readMetadataState,
  readMetadataStatus
} from '../publish/envelope.js'
import {
  assertNftPermissions,
  assertPricingUsable,
  createDatatokenForService,
  createNftWithService,
  createPricingForDatatoken,
  MetadataConflictError,
  PublishIncompleteError,
  prepareMetadataForWrite,
  settleStoredEnvelope,
  waitForMetadataPermission,
  writeMetadata
} from '../publish/index.js'
import { pricingMismatches, readExistingPricing } from '../publish/reuse.js'
import { NodePersistentRemoteStore } from '../remote/NodePersistentRemoteStore.js'
import type { RemoteStore } from '../remote/RemoteStore.js'
import { type DdoSigner, Eip191VcSigner } from '../signing/vc.js'
import {
  editPrice,
  getMetadataEventsInBlock,
  getNftDatatokens,
  setMetadataState
} from '../utils/contracts.js'
import { resolvePublisherTrustedAlgorithms } from '../utils/helpers/trusted-algorithms.js'
import { errorMessage } from '../utils/http.js'
import { getChainId, getOceanConfig } from '../utils/index.js'
import { createKeyedLock } from '../utils/keyedLock.js'
import { guardSigner, type NonceManagement } from '../utils/nonceGuard.js'
import {
  assertValidLimits,
  type EscrowPaymentLimits,
  type ProviderFeeLimits
} from '../utils/paymentLimits.js'
import { getPricingInfo } from '../utils/pricing.js'
import { assertSecureTransport } from '../utils/transport.js'
import type { NautilusAsset } from './Asset/NautilusAsset.js'
import { PLACEHOLDER_ADDRESS } from './Asset/NautilusDDO.js'
import type {
  FileTypes,
  NautilusService,
  ServiceTypes
} from './Asset/Service/NautilusService.js'

export { LogLevel } from '@oceanprotocol/lib'

/** The polling options for `waitForIndexer`, from `PublishOptions.waitForIndexer`. */
function indexerOptions(options: PublishOptions): WaitForIndexerOptions {
  return typeof options.waitForIndexer === 'object'
    ? options.waitForIndexer
    : {}
}

/** A datatoken `completePublish()` reuses, and whether only the creation order says so. */
interface ReusedDatatoken {
  token: string
  byOrder: boolean
}

/**
 * One service in `completePublish()`: the datatoken it reuses, if any, and whether that
 * datatoken's pricing still has to be created.
 */
interface ReuseStep {
  service: NautilusService<ServiceTypes, FileTypes>
  datatokenAddress?: string
  price?: boolean
}

/**
 * Which existing datatoken of the NFT each service reuses in `completePublish()`.
 *
 * A service that already names a datatoken must name one of the NFT's. The NFT's other
 * datatokens go, in creation order, to the services without one, in service order: the
 * order `publish()` created them in. Services left over get new datatokens. More unclaimed
 * datatokens than services to give them to is ambiguous, so that is refused. A match by
 * order is then checked against the datatoken's pricing (`completePublish()`).
 */
function reconcileDatatokens(
  services: NautilusService<ServiceTypes, FileTypes>[],
  onNft: string[],
  nftAddress: string
): Map<NautilusService<ServiceTypes, FileTypes>, ReusedDatatoken> {
  const known = new Map(onNft.map((token) => [token.toLowerCase(), token]))
  const reuse = new Map<
    NautilusService<ServiceTypes, FileTypes>,
    ReusedDatatoken
  >()
  const claimed = new Set<string>()

  for (const service of services) {
    if (!service.datatokenAddress) continue

    const key = service.datatokenAddress.toLowerCase()
    const token = known.get(key)

    if (!token)
      throw new Error(
        `completePublish: service ${service.name || service.id} names datatoken ${service.datatokenAddress}, which is not a datatoken of NFT ${nftAddress} (it has ${onNft.join(', ') || 'none'}). Orders would pay into another asset's token.`
      )
    if (claimed.has(key))
      throw new Error(
        `completePublish: more than one service names datatoken ${service.datatokenAddress}.`
      )

    claimed.add(key)
    reuse.set(service, { token, byOrder: false })
  }

  const unclaimed = onNft.filter((token) => !claimed.has(token.toLowerCase()))
  const without = services.filter((service) => !service.datatokenAddress)

  if (unclaimed.length > without.length)
    throw new Error(
      `completePublish: NFT ${nftAddress} has ${unclaimed.length} datatoken(s) no service names (${unclaimed.join(', ')}), but only ${without.length} service(s) without one, so it is unclear which belongs where. Set datatokenAddress on each service.`
    )

  unclaimed.forEach((token, index) => {
    reuse.set(without[index], { token, byOrder: true })
  })

  return reuse
}

/**
 * Adds `extra` to the error and `note` to its message. An error that cannot take them (a
 * frozen one, a `DOMException` abort reason, whose `message` is a getter, or a thrown
 * string) is wrapped instead: a new `Error` with the note and `extra`, the original as its
 * `cause`.
 */
function annotateError<T extends object>(
  error: unknown,
  extra: T,
  note: string
): Error & T {
  if (error && typeof error === 'object')
    try {
      Object.assign(error, extra)
      const target = error as Error
      if (typeof target.message !== 'string') throw new TypeError('no message')
      target.message += note
      return target as Error & T
    } catch {
      // Wrapped below.
    }

  return Object.assign(
    new Error(`${errorMessage(error)}${note}`, { cause: error }),
    extra
  )
}

/**
 * Attaches the response of a write whose metadata transaction was mined to the error that
 * followed it, as `error.published`, and says so in the message.
 */
function attachPublished(
  error: unknown,
  published: PublishResponse
): Error & { published: PublishResponse } {
  return annotateError(
    error,
    { published },
    ` The metadata transaction ${published.setMetadataTxReceipt.hash} was mined, so ${published.nftAddress} carries the new metadata; the full result is on error.published.`
  )
}

/**
 * `maxProviderFee`, `confirmProviderFees`, `maxEscrowPayment` and `confirmEscrowPayment`
 * set the default for every `access()` and `compute()` call of this instance. Each pair
 * is replaced as a whole: a call that sets `maxProviderFee` or `confirmProviderFees` (even
 * to `undefined`) uses its own pair and neither provider-fee default, and the same holds
 * for `maxEscrowPayment` / `confirmEscrowPayment`. Without them, a non-zero provider fee
 * or escrow payment is refused before anything is spent.
 */
export interface NautilusOptions
  extends ProviderFeeLimits,
    EscrowPaymentLimits {
  /**
   * Where the signed DDO is stored. Required to publish, because nautilus writes a
   * `{remote}` pointer on chain rather than the document itself.
   */
  remoteStore?: RemoteStore
  /**
   * Signs the DDO as a verifiable credential. Defaults to signing with the Ethereum key
   * (`alg: 'ETH-EIP191'`); pass a `WaltIdVcSigner` to issue from a real DID.
   */
  ddoSigner?: DdoSigner
  /**
   * Answers the verifiable-presentation request of a service whose credentials ask for
   * one: a `WalletApi2CredentialProvider` for a node with the native SSI module
   * (`SSIpolicyV2`, OpenID4VP 1.0), a `WaltIdCredentialProvider` for a node with a policy
   * server (`SSIpolicy`). nautilus opens the session itself, so a service gated by
   * addresses only needs none; without one, a service that asks for a presentation is
   * refused before anything is spent.
   */
  credentials?: CredentialProvider
  /**
   * Nodes with the native SSI module: how often, and how far apart, `ssiStatus` is asked
   * after a presentation while the session is still pending. Default 5 attempts, 2 s
   * apart. Each attempt is a signed command.
   */
  ssiStatusPolling?: { attempts?: number; intervalMs?: number }
  /**
   * Where the policy-server sessions of this instance are cached. Defaults to an in-memory
   * store. A session is bound to one (node, asset, service, consumer).
   *
   * A store of your own gets only sessions opened without a presentation; presented ones
   * stay in memory unless `persistPresentedSessions`. Session ids are credentials: keep the
   * store private.
   */
  sessionStore?: SessionStore
  /**
   * Also keep presented sessions in `sessionStore`. Default `false`. The id of a presented
   * session lets anyone read the presentation (`vp_token`) through the node until the
   * verifier forgets it, so opt in only for a store no one else can read.
   */
  persistPresentedSessions?: boolean
  /**
   * How long, in milliseconds from its opening, a cached policy-server session is reused
   * before it is opened again. `0` turns the cache off. Default: `DEFAULT_SESSION_TTL_MS`
   * (2 minutes), well within the 5 minutes walt.id's verifier keeps a session.
   */
  sessionTtlMs?: number
  /**
   * Overrides for the chain config resolved from the signer's network.
   *
   * `config.escrow`, when set here, is the only escrow contract paid compute funds. Left
   * out, nautilus funds the contract the node names when it is the chain's
   * `EnterpriseEscrow` from Ocean's address data (else its `Escrow`), or the chain's Escrow
   * v1 contract that ocean-node on `@oceanprotocol/contracts` 2.9.0 uses.
   *
   * The `escrow` ocean.js's `ConfigHelper` fills in (its `Escrow` entry) does not count as a
   * choice. Spreading `ConfigHelper`'s config in here does, so leave its `escrow` out.
   *
   * `fixedRateExchangeAddress` defaults to the chain's `FixedPriceEnterprise` (see
   * `getOceanConfig`); spreading `ConfigHelper`'s config in here overrides that with the
   * plain `FixedPrice`. Existing exchanges are always used on the contract their datatoken
   * lists.
   */
  config?: Partial<Config>
  /**
   * Accept a plain `http://` `oceanNodeUri` on a host other than `localhost`,
   * `127.0.0.0/8`, `::1` or `*.localhost`. Default `false`: the plaintext pointer (an S3 read
   * key included) and the signed DDO go to the node for encryption, and node auth travels
   * with every request.
   */
  allowInsecureTransport?: boolean
  /**
   * Per-call timeout for the node client's `encrypt` calls, and for `initialize` and the
   * signing of `getComputeLogs` over HTTP, passed to `OceanNodeClient`. Default 120 s.
   */
  requestTimeoutMs?: number
  /**
   * This instance's own logging, e.g. one sink per tenant in a multi-tenant server: either
   * options (level, format, components, sink; those left out follow
   * `Nautilus.configureLogging`), or a logger made with `createLogger(options)`, which
   * several instances can share. Without it, the instance logs through the process-wide
   * configuration.
   */
  logger?: LoggingOptions | Logger
  /**
   * Who chooses transaction nonces. nautilus sends every transaction through a nonce guard
   * wrapped around the signer (`getSigner()` returns it):
   *
   * - `'auto'` (default): for a signer that signs locally (an ethers `Wallet`), nautilus
   *   sends one transaction at a time per chain and address (only the broadcast, not the
   *   wait for mining), with the nonce `max(its own counter, the RPC's pending count)`, so
   *   concurrent publishes and orders of one key in this process do not collide. A
   *   transaction refused for its nonce (`NONCE_EXPIRED`, `REPLACEMENT_UNDERPRICED`,
   *   "already known") that the chain already has is waited for, never sent again; one it
   *   does not have is sent again with a fresh nonce, at most three attempts in all (an
   *   "already known" refusal is never sent again). An order, a
   *   purchase, an approval or an escrow payment is sent again only with proof that the
   *   first transaction can never be mined; otherwise it stops with a `NonceGuardError`
   *   ("may have been sent"). Wallet-managed signers (`JsonRpcSigner`, browser wallets)
   *   keep choosing their own nonces.
   * - `'off'`: nautilus never sets a nonce and never sends a transaction again.
   *
   * Either way, a transaction the chain already has is returned instead of failing, and a
   * failed send is named in the error (ocean.js itself reports only that it returned no
   * transaction). The guard covers this process only: use one key per process.
   *
   * Given another instance's `getSigner()`, `create()` guards the signer underneath it with
   * this instance's options; the two guards share the per-address order and nonce counter.
   */
  nonceManagement?: NonceManagement
  /**
   * A second RPC provider for the chain, asked for the second read before nautilus decides
   * a transaction was never sent: before an order, purchase, approval or escrow payment is
   * sent again after a nonce refusal, and before a stored envelope is removed after a
   * failed metadata transaction. Default: the signer's own provider, read twice. It must
   * be another RPC than the signer's: `create()` refuses the same provider object or the
   * same URL. Without it, nautilus never sends a transaction that moves value again.
   */
  verificationProvider?: Provider
}

export interface PublishOptions {
  /**
   * Block until the indexer has the asset, so the result is immediately resolvable. Pass
   * `{ intervalMs, timeoutMs }` to tune the polling, and `signal` to stop waiting. Throws
   * an `IndexingError` when the node records that it could not index the asset, and an
   * `OceanNodeError` on timeout; an abort rejects with the signal's reason.
   * Either way the metadata transaction was mined: the error carries the full
   * `PublishResponse` as `error.published` (see `PublishedNotIndexed`).
   *
   * There is no `encrypt` option any more: the pointer and the stored envelope are always
   * node-encrypted, and `encrypt: false` throws.
   */
  waitForIndexer?:
    | boolean
    | Pick<WaitForIndexerOptions, 'intervalMs' | 'timeoutMs' | 'signal'>
  /** Override the remote store for this call. */
  remoteStore?: RemoteStore
  /** Override the DDO signer for this call. */
  ddoSigner?: DdoSigner
  /**
   * Before the first transaction, read the node's indexer nonce
   * (`OceanNodeClient.getIndexerNonceState()`, two GETs, nothing signed) and throw an
   * `IndexerNonceStuckError` when the indexer nonce is stuck, since the asset would not be
   * indexed. A node that does not answer is not an error: the check is
   * skipped. Default `true`; `false` skips it.
   */
  checkIndexerNonce?: boolean
}

/** `completePublish()`'s options: those of `publish()`, plus the earlier attempt's transaction. */
export interface CompletePublishOptions extends PublishOptions {
  /**
   * The metadata transaction the failed attempt sent, from
   * `PublishIncompleteError.stored.txHash` (`cleanup: 'kept'`). `completePublish()` then
   * refuses while that transaction is pending, and once it was mined successfully, instead
   * of writing the metadata a second time. A reverted one is no obstacle. Without it,
   * only the signer's pending transaction count guards against a second write.
   */
  metadataTxHash?: string
}

/** How much of a job's status goes into a message or an error. */
const MAX_JOB_STATUS_LENGTH = 200
/** How much of a job's result list goes into a message or an error. */
const MAX_JOB_RESULTS_LENGTH = 1_000

/**
 * A job's status as messages show it, `status 70: Job finished`: the node's text without
 * control characters, redacted and bounded. The raw text goes to the `compute` debug topic
 * when that changed it.
 */
function jobStatus(job: Pick<NodeComputeJob, 'status' | 'statusText'>): string {
  return sanitize(
    `status ${job.status}: ${job.statusText}`,
    MAX_JOB_STATUS_LENGTH,
    'compute'
  )
}

/**
 * The results a job lists, as JSON, made safe the same way: a node can list any number of
 * results with any names, and a warning or an error must not carry all of them. When the
 * list is cut, how many results there are is said, and where to read them all. The whole
 * list, as the node sent it, goes to the `compute` debug topic when the text was cut or
 * cleaned.
 */
function jobResults(job: Pick<NodeComputeJob, 'results'>): string {
  const raw = JSON.stringify(job.results) ?? String(job.results)
  // Each string cleaned before it is quoted: JSON would only escape an ANSI sequence or a
  // line break (`\u001b[2J`, `\r\n`), leaving its text in the message.
  const text =
    JSON.stringify(job.results, (_key, value: unknown) =>
      typeof value === 'string' ? stripControlCharacters(value) : value
    ) ?? raw
  const clean = sanitize(text, MAX_JOB_RESULTS_LENGTH, null)
  // Compared with the list as the node sent it, so a list only cleaned of control
  // characters is handed over too.
  if (clean !== raw && debugEnabled('sensitive', 'compute'))
    debugRaw('compute', 'job results before redaction', job.results)
  if (text.length <= MAX_JOB_RESULTS_LENGTH || !Array.isArray(job.results))
    return clean
  return `${clean} (${job.results.length} results; getComputeStatus() lists them all)`
}

/** Whether the asset-level `allow` list has an `address` entry naming at least one address. */
function hasAddressAllowList(credentials: DdoCredentials | undefined): boolean {
  return (credentials?.allow || []).some(
    (entry) => isAddressCredential(entry) && (entry.values || []).length > 0
  )
}

/**
 * A node as errors and logs name it: `node <origin>` for an HTTP URI, which leaves out the
 * user name, password, path and query that can carry credentials; `the node` otherwise.
 */
function nodeLabel(nodeUri: string): string {
  try {
    const { origin } = new URL(nodeUri)
    if (origin !== 'null') return `node ${origin}`
  } catch {
    // Not a URL, e.g. a peer id.
  }

  return 'the node'
}

/**
 * The nautilus client.
 *
 * @example
 * ```ts
 * import { JsonRpcProvider, Wallet } from 'ethers'
 * import { Nautilus } from '@deltadao/nautilus'
 *
 * const provider = new JsonRpcProvider('https://rpc.dev.pontus-x.eu')
 * const signer = new Wallet('0x…', provider)
 *
 * const nautilus = await Nautilus.create(signer, {
 *   config: { oceanNodeUri: 'https://node.example.org' }
 * })
 *
 * const { url } = await nautilus.access({ assetDid: 'did:ope:…' })
 * ```
 */
export class Nautilus {
  private signer: Signer
  private config!: Config
  private node!: OceanNodeClient
  private options: NautilusOptions
  /**
   * The escrow contract the caller set as `config.escrow`, if any; `compute()` funds only
   * that one. Kept apart from `config.escrow`, which ocean.js fills from `Escrow`.
   */
  private explicitEscrow?: string

  /**
   * One promise chain per NFT (lower-cased), so this instance's publish, edit and
   * lifecycle transactions for one asset never run concurrently. See `withNftLock()`.
   */
  private readonly nftLocks = new Map<string, Promise<void>>()

  /**
   * Serialises this instance's paid compute jobs per (chain, escrow contract, payer, payment
   * token, payee): escrow reads, deposit, authorisation, orders and `computeStart` run one
   * job at a time, so concurrent jobs do not overwrite each other's escrow authorisation.
   * Jobs from other instances or processes are not covered.
   */
  private readonly escrowLock = createKeyedLock()

  /** The one-time check that the publisher is not the node's own key. */
  private nodeKeyCheck?: Promise<void>

  /** Opens and caches the policy-server sessions of `access()` and `compute()`. */
  private readonly policySessions: PolicySessionResolver

  /** Where this instance's log events go: `options.logger`, else the process-wide logger. */
  private readonly log: Logger

  private constructor(signer: Signer, options: NautilusOptions) {
    this.options = options
    this.log = loggerFor(options.logger)
    this.signer = guardSigner(signer, {
      nonceManagement: options.nonceManagement,
      verificationProvider: options.verificationProvider,
      logger: this.log
    })
    this.policySessions = new PolicySessionResolver({
      credentials: options.credentials,
      sessionStore: options.sessionStore,
      persistPresentedSessions: options.persistPresentedSessions,
      sessionTtlMs: options.sessionTtlMs,
      ssiStatusPolling: options.ssiStatusPolling,
      logger: this.log
    })
  }

  /** Creates an instance, resolving the chain config from the signer's network. */
  static async create(
    signer: Signer,
    options: NautilusOptions = {}
  ): Promise<Nautilus> {
    // A malformed ceiling fails here, not at the first paid call.
    assertValidLimits(options)

    if (
      options.nonceManagement !== undefined &&
      options.nonceManagement !== 'auto' &&
      options.nonceManagement !== 'off'
    )
      throw new Error(
        `Nautilus.create: nonceManagement must be 'auto' or 'off', got ${JSON.stringify(options.nonceManagement)}.`
      )

    const instance = new Nautilus(signer, options)

    await instance.init()

    instance.log.emit(
      'chain.config.ready',
      `Nautilus ready on chain ${instance.config.chainId}`,
      {
        chainId: instance.config.chainId,
        nodeUri: instance.config.oceanNodeUri
      }
    )

    return instance
  }

  /**
   * Configures nautilus's logging for the whole process: the lowest `level` printed
   * (default `'warn'`), the `format` of the stderr output (`'pretty'` on a terminal, else
   * `'json'`), the `components` whose `info`/`debug`/`trace` events print, and a `sink`
   * that receives the redacted events instead of stderr. Only the options given change.
   * Overrides `NAUTILUS_LOG_LEVEL`, `NAUTILUS_LOG_FORMAT` and `NAUTILUS_LOG_COMPONENTS`.
   * An instance created with `logger` options uses those over these.
   *
   * `oceanjs` decides what happens to ocean.js's own log lines (its process-wide
   * `LoggerInstance`): `'capture'` (the default) routes them through this logger as
   * `oceanjs.logger.*` events, redacted (the nonce, signature and session ids of ocean.js's
   * payload dump included) and at this level; `'passthrough'` lets ocean.js print them
   * itself, **unredacted**; `'silent'` drops them. ocean.js's own level still decides first
   * which lines it emits (errors only by default). It applies to every ocean.js user in the
   * process, not only to nautilus.
   */
  static configureLogging(options: LoggingConfig): void {
    configureLogging(options)
  }

  /**
   * Turns the sensitive debug channel on or off for the whole process: the raw data
   * nautilus redacts everywhere else (node, wallet, verifier and RPC answers, session ids,
   * signatures, request payloads, storage pointers), so a failure the redacted error does
   * not explain can be diagnosed. Errors, return values, warnings and log events stay
   * exactly as redacted as without it.
   *
   * - `level`: `'off'` (the default), `'sensitive'`, or `'secrets'`, which also prints
   *   long-lived credentials (the RPC URL with its token, S3 secret keys, IPFS JWTs, auth
   *   headers). The signer's private key or mnemonic is never printed: nautilus never holds
   *   them;
   * - `topics`: only these (`node`, `wallet`, `policy`, `rpc`, `order`, `nonce`, `store`,
   *   `compute`). Default: all;
   * - `sink`: receives each `DebugEvent` instead of stderr, where each event is one line
   *   prefixed `[nautilus:debug:sensitive]` or `[nautilus:debug:SECRETS]`.
   *
   * Replaces the whole setting, and overrides `NAUTILUS_DEBUG` and `NAUTILUS_DEBUG_TOPICS`.
   * Turning it on prints a warning on stderr that no log setting suppresses. Never use it
   * in production, and don't share the output unchecked.
   */
  static setDebug(options: DebugOptions): void {
    setDebug(options)
  }

  /**
   * @deprecated Use `Nautilus.configureLogging({ level })`.
   *
   * Sets nautilus's log level for the whole process, mapped from ocean.js's `LogLevel`:
   * `None` → `'silent'`, `Error` → `'error'`, `Warn` → `'warn'`, `Log` → `'info'`,
   * `Verbose` → `'trace'`. For backward compatibility it also still sets ocean.js's own
   * `LoggerInstance` level, which decides what ocean.js itself prints.
   */
  static setLogLevel(level: LogLevel) {
    LoggerInstance.setLevel(level)

    const mapped = fromOceanLogLevel(level)
    if (mapped) configureLogging({ level: mapped })
  }

  // #region setup

  private async init(): Promise<void> {
    const chainId = await getChainId(this.signer)

    // `config.chainId` must not override the network the signer is on: the contract
    // addresses would then belong to another chain than the transactions.
    const configured = this.options.config?.chainId
    if (configured !== undefined && Number(configured) !== chainId)
      throw new Error(
        `Nautilus.create: config.chainId is ${configured}, but the signer's provider is on chain ${chainId}. Connect the signer to the right RPC, or drop config.chainId.`
      )

    // The proofs that a transaction was never sent read both providers: one on another
    // chain would never know the transaction, which proves nothing.
    const verifier = this.options.verificationProvider
    if (verifier) {
      // The same RPC twice is one read source, so it proves nothing a second RPC would: a
      // transaction that moves value would be sent again on the word of one RPC.
      if (sameRpc(verifier, this.signer.provider))
        throw new Error(
          "Nautilus.create: verificationProvider is the signer's own RPC (the same provider, or the same URL). Pass a provider for another RPC of the chain, or leave it out: without it, an order or payment refused for its nonce is never sent again."
        )
      const verifierChainId = Number((await verifier.getNetwork()).chainId)
      if (verifierChainId !== chainId)
        throw new Error(
          `Nautilus.create: verificationProvider is on chain ${verifierChainId}, but the signer's provider is on chain ${chainId}. Pass a provider for the same chain.`
        )
    }

    // Not `ConfigHelper` directly: it only knows the plain `FixedPrice`.
    const defaults = getOceanConfig(chainId)

    if (!defaults)
      this.log.emit(
        'chain.config.no_defaults',
        `No default Ocean config for chain ${chainId}; relying entirely on the config you passed.`,
        { chainId }
      )

    this.config = {
      ...(defaults || {}),
      chainId,
      ...this.options.config
    } as Config

    // Only the caller's own `config.escrow` pins the escrow contract; the one
    // `ConfigHelper` fills in is its address data's `Escrow` entry, not a choice.
    const escrow = this.options.config?.escrow
    this.explicitEscrow =
      typeof escrow === 'string' && escrow.trim() ? escrow.trim() : undefined

    this.assertUsableConfig()

    this.node = new OceanNodeClient({
      nodeUri: this.config.oceanNodeUri as string,
      chainId: this.config.chainId,
      auth: this.signer,
      allowInsecureTransport: this.options.allowInsecureTransport,
      requestTimeoutMs: this.options.requestTimeoutMs,
      logger: this.log
    })
  }

  /**
   * Checks the config can actually be used.
   *
   * Note what is *not* checked any more: `metadataCacheUri`, `providerUri` and
   * `subgraphUri` no longer exist on ocean.js's `Config`. One `oceanNodeUri` replaces the
   * first two, and the subgraph is gone entirely.
   */
  private assertUsableConfig(): void {
    const problems: string[] = []

    if (!(this.config.chainId > 0))
      problems.push('chainId is missing or not positive')
    if (!this.config.oceanNodeUri) problems.push('oceanNodeUri is not set')
    else
      assertSecureTransport(
        this.config.oceanNodeUri,
        'oceanNodeUri',
        this.options.allowInsecureTransport
      )

    for (const field of [
      'nftFactoryAddress',
      'fixedRateExchangeAddress',
      'dispenserAddress'
    ] as const) {
      const value = this.config[field]
      if (!value || !isAddress(value))
        problems.push(`${field} is not a valid address`)
    }

    if (this.explicitEscrow !== undefined && !isAddress(this.explicitEscrow))
      problems.push(
        "escrow is not a valid address (set the chain's EnterpriseEscrow contract, or leave escrow out to use Ocean's address data)"
      )

    if (problems.length)
      throw new Error(
        `Cannot initialize Nautilus on chain ${this.config.chainId}: ${problems.join('; ')}. ConfigHelper only ships a few networks (Pontus-X devnet is 32456); pass the missing fields as \`config\` to Nautilus.create().`
      )
  }

  // #endregion

  // #region accessors

  getOceanConfig(): Config {
    return this.config
  }

  /** The ocean-node client, for calls nautilus does not wrap. */
  getNodeClient(): OceanNodeClient {
    return this.node
  }

  /**
   * The signer nautilus sends with: the one given to `create()`, wrapped in the nonce guard
   * (see `NautilusOptions.nonceManagement`). Transactions sent through it share the
   * guard's per-address order and nonce counter with nautilus's own.
   */
  getSigner(): Signer {
    return this.signer
  }

  /**
   * Swaps in a credential provider after construction, or removes it with `undefined`.
   * Cached sessions stay.
   */
  setCredentialProvider(credentials: CredentialProvider | undefined): void {
    this.policySessions.setCredentialProvider(credentials)
  }

  /**
   * What a node's native SSI module offers (`status.ssi`): the credential formats, VC
   * policies, rego, the Gaia-X label levels, whether it still reads `SSIpolicy`, and its
   * verifier host. `null` for a node without the module (it may have a policy server),
   * `undefined` when its status cannot be read. Default: the configured node.
   */
  async getSsiCapabilities(
    nodeUri?: string
  ): Promise<SsiCapabilities | null | undefined> {
    return this.operation('getSsiCapabilities', () =>
      (nodeUri
        ? this.node.forEndpoint(nodeUri)
        : this.node
      ).getSsiCapabilities()
    )
  }

  /**
   * Checks rego code for an `SSIpolicyV2` value before publishing it. First the node's
   * static rules, locally (`regoProblem`) and, with `policy`, the value itself
   * (`validateSsiPolicyV2Value`): a problem there answers `{ valid: false }` without a
   * request. Then the node compiles the code in its verifier's OPA (`validateRego`, signed
   * by this instance's signer).
   *
   * Only an authorized publisher or an admin of the node may ask it; anyone else gets an
   * `OceanNodeError` with status 403. Default node: the configured one; pass the node of
   * the service the policy will gate.
   */
  async validateRego(
    code: string,
    options: { policy?: SsiPolicyV2Value; nodeUri?: string } = {}
  ): Promise<RegoValidationResult> {
    return this.operation('validateRego', async () => {
      const problem = regoProblem(code)
      if (problem) return { valid: false, errors: [problem] }

      if (options.policy !== undefined)
        try {
          validateSsiPolicyV2Value(options.policy)
        } catch (error) {
          return {
            valid: false,
            errors: [`policy: ${errorMessage(error)}`]
          }
        }

      const node = options.nodeUri
        ? this.node.forEndpoint(options.nodeUri)
        : this.node
      return node.validateRego(code, options.policy)
    })
  }

  // #endregion

  // #region metadata

  /** Resolves an asset by DID. */
  async getAsset(did: string): Promise<AssetV5> {
    return this.operation('getAsset', () => this.node.resolve(did))
  }

  /** Resolves several assets in one query, keyed by lower-cased DID. */
  async getAssets(dids: string[]): Promise<Record<string, AssetV5>> {
    return this.operation('getAssets', () => this.node.resolveMany(dids))
  }

  /** Raw metadata search against the node's index. */
  async query(query: SearchQuery): Promise<unknown> {
    return this.operation('query', () => this.node.query(query))
  }

  /**
   * Blocks until the indexer has the asset, or the update identified by `txid`.
   *
   * Throws an `IndexingError` with the node's message when the node records that it
   * could not index it, and an `OceanNodeError` once `timeoutMs` (default 5 minutes) is up.
   */
  async waitForIndexer(
    did: string,
    txid?: string,
    options?: WaitForIndexerOptions
  ): Promise<AssetV5> {
    return this.operation('waitForIndexer', () =>
      this.node.waitForIndexer(did, txid, options)
    )
  }

  // #endregion

  // #region publish

  /**
   * Publishes a new asset.
   *
   * Creates one NFT-plus-datatoken bundle for the first service and a datatoken for each
   * further one, validates the DDO locally, signs it, stores it, reads it back
   * (`RemoteStore.verify`), and writes the pointer.
   */
  async publish(
    asset: NautilusAsset,
    options: PublishOptions = {}
  ): Promise<PublishResponse> {
    return this.operation('publish', (log) =>
      this.runPublish(asset, options, log)
    )
  }

  /** `publish()`, within its operation. */
  private async runPublish(
    asset: NautilusAsset,
    options: PublishOptions,
    log: Logger
  ): Promise<PublishResponse> {
    assertEncryptOption(options)
    assertWritableState(asset.lifecycleState ?? 0, 'the asset')

    const owner = await this.ownerForNewAsset(asset, 'publish')
    const services = asset.ddo.services

    if (!services.length)
      throw new Error('Cannot publish an asset with no services.')

    // A publish always mints fresh datatokens. A `datatokenAddress` still on a service (from
    // an earlier attempt, or copied by `ServiceBuilder`) belongs to another NFT: it would end
    // up in `PublishIncompleteError.datatokens`, and `completePublish()` would then refuse
    // the service for naming a datatoken this NFT does not have.
    for (const service of services) service.datatokenAddress = undefined

    // Everything that does not need an on-chain address happens first. A missing remote
    // store, an unreachable serviceEndpoint or a file the node cannot read are all
    // failures of configuration, and discovering them after the NFT and datatokens had
    // been created only burned gas and left orphaned tokens behind.
    const remoteStore = this.requireRemoteStore(options)
    const ddoSigner = this.resolveDdoSigner(options)
    const issuer = await ddoSigner.getIssuer()

    await resolvePublisherTrustedAlgorithms(this.node, services)
    await this.assertServicesPublishable(services)
    await assertPricingUsable({
      signer: this.signer,
      chainConfig: this.config,
      services
    })
    const preflight = await this.assertValidBeforeSpend({
      ddoSigner,
      asset,
      create: true,
      nftAddress: PLACEHOLDER_ADDRESS,
      issuer
    })

    // The DID depends on the NFT address, so the DDO can only be stored after the mint. A
    // store that can tell it will fail says so now, before anything is spent.
    await remoteStore.check?.()
    await this.warnIfPublisherIsNode(log)
    await this.warnIfPolicyServerDeniesAll(log, asset)
    await this.checkSsiBeforeSpend(log, asset, preflight)
    await this.assertIndexerNotStuck(options, log)

    const published: PublishedService[] = []

    // The first service is bundled with the NFT, so publishing a single-service asset costs
    // one transaction rather than three.
    const [first, ...rest] = services

    const created = await createNftWithService({
      signer: this.signer,
      chainConfig: this.config,
      nftParams: asset.getNftParams(owner),
      service: first,
      owner,
      logger: log
    })

    first.datatokenAddress = created.datatokenAddress
    published.push({
      service: first,
      datatokenAddress: created.datatokenAddress,
      tx: created.tx
    })

    const response = await this.withNftLock(created.nftAddress, async () => {
      // From here on the NFT exists. A failure leaves it without metadata, so report it in
      // a form `completePublish()` can pick up rather than as a bare error.
      let result: Awaited<ReturnType<Nautilus['writeAsset']>>
      try {
        published.push(
          ...(await this.createDatatokens(created.nftAddress, rest, owner))
        )

        result = await this.writeAsset({
          asset,
          nftAddress: created.nftAddress,
          create: true,
          lifecycleState: asset.lifecycleState ?? 0,
          remoteStore,
          ddoSigner,
          issuer,
          log
        })
      } catch (error) {
        throw new PublishIncompleteError(
          created.nftAddress,
          services.flatMap((service) =>
            service.datatokenAddress ? [service.datatokenAddress] : []
          ),
          error
        )
      }

      return this.assertAloneInBlock(
        {
          ...result,
          nftAddress: created.nftAddress,
          services: published
        },
        log
      )
    })

    return this.finishWrite(response, options)
  }

  /**
   * Finishes a publish that failed after its NFT was minted.
   *
   * `publish()` throws a `PublishIncompleteError` in that case. Pass its `nftAddress` and
   * the asset, either the same object or one rebuilt the same way. Before any
   * transaction this checks that the signer owns the NFT, that the configured ERC721
   * factory created it, that its lifecycle state takes metadata, that the signer holds the
   * permissions the writes need, and that every datatoken a service already names belongs
   * to it. Services without a datatoken get the NFT's unclaimed ones (the one bundled at
   * mint first, in service order) and only the rest get new ones. A reused datatoken whose
   * pricing never got created is priced now; one that has pricing must match the service's
   * pricing config, or the call is refused. The response lists every service. Refuses an
   * NFT that already has metadata; use `edit()` there.
   *
   * A metadata transaction the failed attempt sent may still be pending, and the NFT then
   * reads as having no metadata. So it also refuses while the signer has pending
   * transactions (`getNonce('pending')` above `getNonce('latest')`), and, given
   * `options.metadataTxHash`, while that transaction is pending or once it succeeded.
   */
  async completePublish(
    nftAddress: string,
    asset: NautilusAsset,
    options: CompletePublishOptions = {}
  ): Promise<PublishResponse> {
    return this.operation('completePublish', (log) =>
      this.runCompletePublish(nftAddress, asset, options, log)
    )
  }

  /** `completePublish()`, within its operation. */
  private async runCompletePublish(
    nftAddress: string,
    asset: NautilusAsset,
    options: CompletePublishOptions,
    log: Logger
  ): Promise<PublishResponse> {
    assertEncryptOption(options)
    assertWritableState(asset.lifecycleState ?? 0, 'the asset')

    if (!isAddress(nftAddress))
      throw new Error(`completePublish: ${nftAddress} is not an address.`)

    const { metadataTxHash } = options
    if (metadataTxHash !== undefined && !isHexString(metadataTxHash, 32))
      throw new Error(
        `completePublish: metadataTxHash ${metadataTxHash} is not a transaction hash.`
      )

    const owner = await this.ownerForNewAsset(asset, 'completePublish')
    const services = asset.ddo.services

    if (!services.length)
      throw new Error('Cannot publish an asset with no services.')

    const response = await this.withNftLock(nftAddress, async () => {
      // Before the metadata read: a pending write reads as "no metadata", and one mined
      // between these checks and that read shows up there.
      if (metadataTxHash)
        await this.assertEarlierWriteSettled(nftAddress, metadataTxHash)
      await this.assertNoPendingTransactions(nftAddress, log)

      const status = await readMetadataStatus(
        new Nft(this.signer, this.config.chainId, this.config),
        nftAddress
      )

      if (status.hasMetadata)
        throw new Error(
          `${nftAddress} already has metadata, so there is no publish left to complete. Use edit() to change it.`
        )
      assertWritableState(status.state, `NFT ${nftAddress}`)

      await this.assertOwnFactoryNft(nftAddress)
      const plan = await this.planReuse(
        services,
        reconcileDatatokens(
          services,
          await getNftDatatokens(this.signer, nftAddress),
          nftAddress
        ),
        owner
      )
      await assertNftPermissions({
        signer: this.signer,
        chainConfig: this.config,
        nftAddress,
        deployDatatokens: plan.some(
          (step) => !step.datatokenAddress || step.price
        ),
        operation: 'completePublish'
      })

      const remoteStore = this.requireRemoteStore(options)
      const ddoSigner = this.resolveDdoSigner(options)
      const issuer = await ddoSigner.getIssuer()

      await resolvePublisherTrustedAlgorithms(this.node, services)
      await this.assertServicesPublishable(services)
      await assertPricingUsable({
        signer: this.signer,
        chainConfig: this.config,
        services: plan
          .filter((step) => !step.datatokenAddress || step.price)
          .map((step) => step.service)
      })
      const preflight = await this.assertValidBeforeSpend({
        ddoSigner,
        asset,
        create: true,
        nftAddress,
        issuer
      })
      await remoteStore.check?.()
      await this.warnIfPublisherIsNode(log)
      await this.warnIfPolicyServerDeniesAll(log, asset, nftAddress)
      await this.checkSsiBeforeSpend(log, asset, preflight, nftAddress)
      await this.assertIndexerNotStuck(options, log)

      // Every reused datatoken is on its service before the first transaction, so a retry
      // after a failure further down finds them by name.
      for (const step of plan)
        if (step.datatokenAddress)
          step.service.datatokenAddress = step.datatokenAddress

      const published: PublishedService[] = []

      for (const { service, datatokenAddress, price } of plan) {
        if (!datatokenAddress) {
          published.push(
            ...(await this.createDatatokens(nftAddress, [service], owner))
          )
          continue
        }

        published.push({
          service,
          datatokenAddress,
          reused: true,
          ...(price
            ? {
                tx: await createPricingForDatatoken({
                  signer: this.signer,
                  chainConfig: this.config,
                  datatokenAddress,
                  service,
                  owner
                })
              }
            : {})
        })
      }

      const result = await this.writeAsset({
        asset,
        nftAddress,
        create: true,
        lifecycleState: asset.lifecycleState ?? 0,
        remoteStore,
        ddoSigner,
        issuer,
        log
      })

      return this.assertAloneInBlock(
        {
          ...result,
          nftAddress,
          services: published
        },
        log
      )
    })

    return this.finishWrite(response, options)
  }

  /**
   * What `completePublish()` does for each service, decided from chain reads alone before
   * any transaction: reuse a datatoken as it is, reuse it and create its pricing, or
   * (no `datatokenAddress`) create a new one.
   *
   * A reused datatoken that has pricing must match the service's pricing config
   * (`pricingMismatches`), since `completePublish()` does not change existing pricing. A
   * mismatch on a datatoken matched only by creation order means the order cannot be
   * trusted, so the caller is asked to name the datatokens.
   */
  private async planReuse(
    services: NautilusService<ServiceTypes, FileTypes>[],
    reuse: Map<NautilusService<ServiceTypes, FileTypes>, ReusedDatatoken>,
    owner: string
  ): Promise<ReuseStep[]> {
    const plan: ReuseStep[] = []

    for (const service of services) {
      const match = reuse.get(service)
      const name = service.name || service.id

      if (!match) {
        plan.push({ service })
        continue
      }

      const info = await getPricingInfo(this.signer, match.token, this.config)

      if (info.schema === 'none') {
        if (!service.pricing)
          throw new Error(
            `completePublish: datatoken ${match.token} has no pricing, and service ${name} has no pricing config to create it from. Call setPricing() on the service.`
          )

        plan.push({ service, datatokenAddress: match.token, price: true })
        continue
      }

      const mismatches = pricingMismatches({
        pricing: service.pricing,
        existing: await readExistingPricing({
          signer: this.signer,
          chainConfig: this.config,
          datatokenAddress: match.token,
          info
        }),
        owner,
        nftFactoryAddress: this.config.nftFactoryAddress as string,
        dispenserAddress: this.config.dispenserAddress,
        datatokenAddress: match.token
      })

      if (mismatches.length)
        throw new Error(
          match.byOrder
            ? `completePublish: datatoken ${match.token} would go to service ${name} by creation order, but its pricing does not match that service's: ${mismatches.join('; ')}. Nothing was sent. Set datatokenAddress on each service to say which datatoken belongs to it.`
            : `completePublish: datatoken ${match.token}, which service ${name} names, is priced differently from the service's pricing config: ${mismatches.join('; ')}. completePublish() does not change existing pricing, so nothing was sent. Make the service's setPricing() match the datatoken's pricing.`
        )

      plan.push({ service, datatokenAddress: match.token })
    }

    return plan
  }

  /**
   * The owner of a new asset, which must be the signer. The NFT, its datatokens and their
   * pricing are created for `asset.owner`, but the transactions after the mint need the
   * signer to hold the NFT's roles, so an `asset.owner` other than the signer would leave
   * the NFT stranded without metadata. Refused before the mint.
   */
  private async ownerForNewAsset(
    asset: NautilusAsset,
    operation: string
  ): Promise<string> {
    const signer = getAddress(await this.signer.getAddress())

    if (
      asset.owner &&
      (!isAddress(asset.owner) || getAddress(asset.owner) !== signer)
    )
      throw new Error(
        `${operation}: the asset's owner ${asset.owner} is not the signer ${signer}. The NFT, its datatokens and their pricing are created for the asset's owner, while every transaction after the mint needs the signer to hold the NFT's roles. Nothing was sent. Publish with the owner's signer, or transfer the NFT once it is published.`
      )

    return asset.owner || signer
  }

  /**
   * Refuses an NFT the signer does not own, or one the configured ERC721 factory did not
   * create. Before `completePublish()` spends anything on it.
   */
  private async assertOwnFactoryNft(nftAddress: string): Promise<void> {
    const signerAddress = getAddress(await this.signer.getAddress())
    const nft = new Nft(this.signer, this.config.chainId, this.config)
    const nftOwner = await nft.getNftOwner(nftAddress)

    if (!nftOwner || getAddress(nftOwner) !== signerAddress)
      throw new Error(
        `completePublish: NFT ${nftAddress} is owned by ${nftOwner}, not by the signer ${signerAddress}. Refusing to write a DDO onto an NFT someone else controls.`
      )

    const factory = new NftFactory(
      this.config.nftFactoryAddress as string,
      this.signer,
      this.config.chainId,
      this.config
    )
    const listed = await factory.checkNFT(nftAddress)

    if (
      !listed ||
      !isAddress(listed) ||
      getAddress(listed) !== getAddress(nftAddress)
    )
      throw new Error(
        `completePublish: NFT ${nftAddress} was not created by the ERC721 factory ${this.config.nftFactoryAddress}.`
      )
  }

  /**
   * Refuses to complete while the earlier attempt's metadata transaction (`txHash`) is
   * pending, or once it was mined successfully: either way it writes, or wrote, the
   * metadata, and completing would write it a second time. A reverted transaction changed
   * nothing. One the RPC does not know was dropped or replaced; the pending-transaction
   * check and the metadata read that follow cover both.
   */
  private async assertEarlierWriteSettled(
    nftAddress: string,
    txHash: string
  ): Promise<void> {
    const provider = this.signer.provider

    if (!provider)
      throw new Error(
        `completePublish: the signer has no provider, so metadata transaction ${txHash} cannot be looked up. Nothing was sent.`
      )

    const receipt = await provider.getTransactionReceipt(txHash)

    if (receipt) {
      if (receipt.status === 0) return

      throw new Error(
        `completePublish: metadata transaction ${txHash} of the earlier attempt was mined in block ${receipt.blockNumber}, so NFT ${nftAddress} has its metadata and there is no publish left to complete. Nothing was sent. Use edit() to change it.`
      )
    }

    if (await provider.getTransaction(txHash))
      throw new Error(
        `completePublish: metadata transaction ${txHash} of the earlier attempt is still pending. Once mined, it gives NFT ${nftAddress} its metadata, so completing now would write it twice. Nothing was sent. Wait until it is mined or dropped, then call completePublish() again.`
      )
  }

  /**
   * Refuses to complete while the signer has transactions that are not mined yet
   * (`getNonce('pending')` above `getNonce('latest')`). One of them may be the earlier
   * attempt's metadata transaction: the NFT reads as having no metadata until it is mined,
   * so completing now could write the metadata twice. Any pending transaction of the
   * signer counts, since nautilus cannot tell which it is. Best effort: when the counts
   * cannot be read, it warns and goes on.
   */
  private async assertNoPendingTransactions(
    nftAddress: string,
    log: Logger
  ): Promise<void> {
    let pending: number
    let latest: number
    try {
      ;[pending, latest] = await Promise.all([
        this.signer.getNonce('pending'),
        this.signer.getNonce('latest')
      ])
    } catch (error) {
      log.emit(
        'publish.preflight.pending_unreadable',
        `completePublish could not read the signer's pending transaction count, so it cannot tell whether an earlier metadata transaction for ${nftAddress} is still pending.`,
        { nftAddress, error }
      )
      return
    }

    if (pending > latest)
      throw new Error(
        `completePublish: the signer ${await this.signer.getAddress()} has ${pending - latest} transaction(s) not mined yet (nonces ${latest} to ${pending - 1}). One may be the earlier attempt's metadata transaction, and NFT ${nftAddress} reads as having no metadata until it is mined, so completing now could write it twice. Nothing was sent. Wait until they are mined or dropped, then call completePublish() again.`
      )
  }

  /**
   * Creates a datatoken, with its pricing, on the NFT for each service.
   *
   * `createDatatokenForService()` sets `service.datatokenAddress` before the pricing, so a
   * pricing failure still leaves the datatoken on record for `PublishIncompleteError`.
   * Every datatoken this creates, priced or not, is also added to `created`.
   */
  private async createDatatokens(
    nftAddress: string,
    services: NautilusService<ServiceTypes, FileTypes>[],
    owner: string,
    created: string[] = []
  ): Promise<PublishedService[]> {
    const published: PublishedService[] = []

    for (const service of services) {
      const before = service.datatokenAddress
      try {
        const { datatokenAddress, tx } = await createDatatokenForService({
          signer: this.signer,
          chainConfig: this.config,
          nftAddress,
          service,
          owner
        })

        published.push({ service, datatokenAddress, tx })
      } finally {
        if (service.datatokenAddress && service.datatokenAddress !== before)
          created.push(service.datatokenAddress)
      }
    }

    return published
  }

  /**
   * Republishes an edited asset.
   *
   * Only services carrying a new pricing config get a new datatoken; everything else is
   * merged over the published document, so changing one field does not require resupplying
   * the rest. Before any datatoken is minted, the remote store is checked, and so are the
   * NFT's lifecycle state and the signer's permissions, under the per-NFT lock. A failure
   * after a datatoken was created names it, as `error.datatokens`.
   */
  async edit(
    asset: NautilusAsset,
    options: PublishOptions = {}
  ): Promise<PublishResponse> {
    return this.operation('edit', (log) => this.runEdit(asset, options, log))
  }

  /** `edit()`, within its operation. */
  private async runEdit(
    asset: NautilusAsset,
    options: PublishOptions,
    log: Logger
  ): Promise<PublishResponse> {
    const baseline = asset.ddo.getOriginalDDO()

    if (!baseline)
      throw new Error(
        'edit() needs an asset built from a resolved DDO. Construct the AssetBuilder with the asset you fetched.'
      )

    assertEncryptOption(options)
    assertWritableState(asset.lifecycleState ?? 0, 'the asset')

    const nftAddress = getNftAddress(baseline)
    const owner = asset.owner || (await this.signer.getAddress())
    const priced = asset.ddo.services.filter((service) => service.pricing)

    const response = await this.withNftLock(nftAddress, async () => {
      // Inside the lock, so a lifecycle change this instance started for the NFT has landed:
      // a DEPRECATED or REVOKED asset can never take metadata again.
      const onChainState = await readMetadataState(
        new Nft(this.signer, this.config.chainId, this.config),
        nftAddress
      )
      assertWritableState(onChainState, `NFT ${nftAddress}`)

      // The state the builder took over from the indexed DDO may predate a
      // setAssetLifecycleState() (or the index may lag one), and writing it would undo that
      // change. Only a state set on the builder replaces the one on chain.
      const lifecycleState = asset.hasRequestedLifecycleState
        ? (asset.lifecycleState ?? 0)
        : onChainState
      await assertNftPermissions({
        signer: this.signer,
        chainConfig: this.config,
        nftAddress,
        deployDatatokens: priced.length > 0,
        operation: 'edit'
      })

      const remoteStore = this.requireRemoteStore(options)
      const ddoSigner = this.resolveDdoSigner(options)
      const issuer = await ddoSigner.getIssuer()

      await resolvePublisherTrustedAlgorithms(this.node, asset.ddo.services)
      await this.assertServicesPublishable(asset.ddo.services)
      await assertPricingUsable({
        signer: this.signer,
        chainConfig: this.config,
        services: priced
      })
      // The NFT is real on an edit; only the datatokens of newly priced services are not.
      const preflight = await this.assertValidBeforeSpend({
        ddoSigner,
        asset,
        create: false,
        nftAddress,
        issuer
      })
      await remoteStore.check?.()
      await this.warnIfPublisherIsNode(log)
      await this.warnIfPolicyServerDeniesAll(log, asset)
      await this.checkSsiBeforeSpend(log, asset, preflight)
      await this.assertIndexerNotStuck(options, log)

      const published: PublishedService[] = []
      const created: string[] = []
      let minting = true
      let result: Awaited<ReturnType<Nautilus['writeAsset']>>
      try {
        published.push(
          ...(await this.createDatatokens(nftAddress, priced, owner, created))
        )
        minting = false

        result = await this.writeAsset({
          asset,
          nftAddress,
          create: false,
          lifecycleState,
          remoteStore,
          ddoSigner,
          issuer,
          log
        })
      } catch (error) {
        if (!created.length) throw error

        throw annotateError(
          error,
          { datatokens: created },
          ` edit() had created datatoken(s) ${created.join(', ')} on NFT ${nftAddress} (error.datatokens, and on each service's datatokenAddress)${minting ? `; ${created[created.length - 1]} may have no pricing yet` : ''}. Unless the metadata transaction was sent, no metadata references them, and a retried edit() creates new ones.`
        )
      }

      return this.assertAloneInBlock(
        {
          ...result,
          nftAddress,
          services: published
        },
        log
      )
    })

    return this.finishWrite(response, options)
  }

  /**
   * Runs `fn` after every earlier publish, edit or lifecycle change this instance started
   * for the NFT, so their transactions never interleave. Other instances and processes are
   * not covered; `assertAloneInBlock()` reports what slips through.
   */
  private async withNftLock<T>(
    nftAddress: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const key = nftAddress.toLowerCase()
    const previous = this.nftLocks.get(key) ?? Promise.resolve()

    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.nftLocks.set(key, tail)

    try {
      await previous
      return await fn()
    } finally {
      release()
      if (this.nftLocks.get(key) === tail) this.nftLocks.delete(key)
    }
  }

  /**
   * Throws a `MetadataConflictError` when another `MetadataCreated`/`MetadataUpdated` for
   * the NFT landed in the same block as this one.
   *
   * ocean-node indexes only the first metadata event of an asset per block
   * (`isUpdateable`), and nothing on chain shows that it dropped the other. Sequential calls
   * from one instance cannot collide (each waits for its receipt, and `withNftLock()`
   * serializes concurrent ones); this catches writes from other instances or processes.
   * Best effort: when the logs cannot be read, it logs that and goes on.
   */
  private async assertAloneInBlock(
    response: PublishResponse,
    log: Logger
  ): Promise<PublishResponse> {
    const receipt = response.setMetadataTxReceipt
    if (typeof receipt?.blockNumber !== 'number') return response

    let events: { transactionHash: string }[]
    try {
      events = await getMetadataEventsInBlock(
        this.signer,
        response.nftAddress,
        receipt.blockNumber
      )
    } catch (error) {
      log.emit(
        'publish.metadata.events_unchecked',
        `Could not check block ${receipt.blockNumber} for other metadata events on ${response.nftAddress}.`,
        {
          nftAddress: response.nftAddress,
          blockNumber: receipt.blockNumber,
          error
        }
      )
      return response
    }

    const ours = receipt.hash.toLowerCase()
    const others = events
      .map((event) => event.transactionHash)
      .filter((hash) => hash.toLowerCase() !== ours)

    if (!others.length) return response

    throw new MetadataConflictError(
      response,
      others,
      events[0]?.transactionHash.toLowerCase() === ours
    )
  }

  /**
   * Waits for the indexer if asked to, and reports it. The metadata is on chain by now, so
   * a failed or timed-out wait carries the response as `error.published`.
   */
  private async finishWrite(
    response: PublishResponse,
    options: PublishOptions
  ): Promise<PublishResponse> {
    if (!options.waitForIndexer) return response

    try {
      await this.node.waitForIndexer(
        response.ddo.id as string,
        response.setMetadataTxReceipt.hash,
        indexerOptions(options)
      )
    } catch (error) {
      throw attachPublished(error, response)
    }

    return { ...response, indexed: true }
  }

  /**
   * Warns, once per instance, when the publisher's address is the node's own
   * (`providerAddress` from `GET /`). The indexer then signs its decrypt calls with the
   * same key and nonce sequence as the publisher's requests, they collide, and decrypt
   * fails with 401: the asset goes on chain but is never indexed. Best effort.
   *
   * The check runs once, so its events belong to the operation that ran it (`log`).
   */
  private warnIfPublisherIsNode(log: Logger): Promise<void> {
    this.nodeKeyCheck ??= (async () => {
      try {
        const [nodeAddress, publisher] = await Promise.all([
          this.node.getNodeAddress(),
          this.signer.getAddress()
        ])

        if (nodeAddress && getAddress(publisher) === getAddress(nodeAddress))
          log.emit(
            'publish.preflight.publisher_is_node',
            `The publisher ${publisher} is the node's own address (${this.node.nodeUri} reports providerAddress ${nodeAddress}). The indexer signs its decrypt calls with that key, so its nonces collide with yours and decrypt fails with 401: the asset goes on chain but is not indexed. Publish with a different key than the node's.`,
            { publisher, nodeAddress, nodeUri: this.node.nodeUri },
            { once: nodeAddress }
          )
      } catch (error) {
        log.emit(
          'publish.preflight.node_address_unreadable',
          "Could not read the node's address.",
          { nodeUri: this.node.nodeUri, error }
        )
      }
    })()

    return this.nodeKeyCheck
  }

  /**
   * Warns when a node that checks this asset has a policy server and the asset-level
   * `credentials` hold no address allow list: `{}`, or an `allow` list without an
   * `address` entry that names an address. That policy server checks the consumer's
   * address against the asset-level allow list before anything else and refuses an
   * address that is not on it, so it refuses every consumer: the asset is published, but
   * nobody can download it or run compute on it.
   *
   * The nodes asked are the configured one and each service's `serviceEndpoint`; each
   * node that has a policy server warns. Best effort: a node whose status cannot be read is
   * skipped. Never throws.
   *
   * Once per node and asset, so a server that publishes or edits the same asset again is
   * not told again. The asset is its DID when it has one (an edit, or `completePublish`
   * with its NFT); before the mint there is no DID, so it is the publisher's address and
   * the asset's name: assets with the same name and publisher warn once per node. A
   * publish and a later edit of the same asset therefore warn once each. Endpoints that
   * differ only in a trailing slash are one node.
   */
  private async warnIfPolicyServerDeniesAll(
    log: Logger,
    asset: NautilusAsset,
    nftAddress?: string
  ): Promise<void> {
    if (hasAddressAllowList(asset.ddo.credentials)) return

    const did =
      asset.ddo.id ||
      (nftAddress ? expectedDid(nftAddress, this.config.chainId) : undefined)
    const name = asset.ddo.metadata.name ?? ''
    const endpoints = new Set(
      [
        this.node.nodeUri,
        ...asset.ddo.services.map((service) => service.serviceEndpoint)
      ]
        .filter(Boolean)
        .map((endpoint) => endpoint.replace(/\/+$/, ''))
    )
    let subject: string | undefined = did

    for (const endpoint of endpoints) {
      let configured: boolean | undefined
      try {
        configured = await this.node.forEndpoint(endpoint).hasPolicyServer()
      } catch (error) {
        log.emit(
          'publish.preflight.policy_server_unknown',
          'Could not ask the node whether it has a policy server.',
          { endpoint, error }
        )
        continue
      }

      if (!configured) continue
      // Before the mint: the publisher and the name, so another publisher's asset of the
      // same name (another tenant of a server) is still warned about.
      subject ??= JSON.stringify([
        await this.signer.getAddress().catch(() => ''),
        name
      ])
      log.emit(
        'publish.preflight.denies_all',
        `${endpoint} has a policy server, and this asset's credentials have no address allow list (credentials: {}, or an allow list without an 'address' entry). The policy server checks the consumer's address against that list first, so it denies every consumer: the asset will be published, but nobody can download it or compute on it. Add the consumers' addresses with addCredentialAddresses(CredentialListTypes.ALLOW, [...]) before publishing.`,
        did ? { endpoint, did } : { endpoint, name },
        { once: JSON.stringify(['denies-all', endpoint, subject]) }
      )
    }
  }

  /**
   * Checks the SSI policies together for each service. Only the native module translates
   * legacy entries into native policies and applies its limits to them.
   * Warns when a service's node will not be able to check the asset's or the service's SSI
   * entries, so nobody (or everybody) could get access:
   *
   *   - `publish.preflight.ssi_v2_unsupported`: an `SSIpolicyV2` entry on a node without the
   *     native SSI module (no `status.ssi`): it does not gate on it;
   *   - `publish.preflight.ssi_disabled`: an SSI entry on a node whose SSI module has no
   *     verifier: it denies every consumer;
   *   - `publish.preflight.ssi_legacy`: a deprecated `SSIpolicy` entry on a node with the
   *     native module: translated while the node keeps `legacyFormat`, refused otherwise;
   *   - `publish.preflight.gaiax_unsupported`: a Gaia-X label level the node cannot check.
   *
   * Capability warnings are best effort, once per node, asset and kind.
   */
  private async checkSsiBeforeSpend(
    log: Logger,
    asset: NautilusAsset,
    preflight: Record<string, unknown>,
    nftAddress?: string
  ): Promise<void> {
    const assetCredentials = getCredentials(preflight)
    const subject =
      asset.ddo.id ||
      (nftAddress ? expectedDid(nftAddress, this.config.chainId) : undefined) ||
      JSON.stringify([
        await this.signer.getAddress().catch(() => ''),
        asset.ddo.metadata.name ?? ''
      ])

    for (const service of getServices(preflight)) {
      const credentials = getServiceCredentials(service)
      const blocks = [assetCredentials, credentials]
      if (
        !blocks.some(
          (block) =>
            block.allow?.some(isSsiEntry) || block.deny?.some(isSsiEntry)
        )
      )
        continue

      const endpoint = (service.serviceEndpoint || this.node.nodeUri).replace(
        /\/+$/,
        ''
      )
      let capabilities: Awaited<
        ReturnType<OceanNodeClient['getSsiCapabilities']>
      >
      try {
        capabilities = await this.node
          .forEndpoint(endpoint)
          .getSsiCapabilities()
      } catch {
        capabilities = undefined
      }
      const policies = capabilities
        ? blocks
        : blocks.map((block) => ({
            allow: block.allow?.filter(isSsiPolicyV2Credential),
            deny: block.deny?.filter(isSsiPolicyV2Credential)
          }))
      validateSsiPolicyCombination(...policies)
      if (capabilities === undefined) continue

      const fields = { endpoint, serviceId: service.id }
      const once = (kind: string) => ({
        once: JSON.stringify([kind, endpoint, subject, service.id])
      })
      const v2 = blocks.some(
        (block) =>
          Array.isArray(block?.allow) &&
          block.allow.some(isSsiPolicyV2Credential)
      )

      if (capabilities === null) {
        if (v2)
          log.emit(
            'publish.preflight.ssi_v2_unsupported',
            `${endpoint} has no native SSI module, so it does not check the SSIpolicyV2 entries of service ${service.id}. Publish the service on a node with the SSI module (status.ssi), or gate it with SSIpolicy for a node with a policy server.`,
            fields,
            once('ssi-v2-unsupported')
          )
        continue
      }

      if (!capabilities.enabled)
        log.emit(
          'publish.preflight.ssi_disabled',
          `${endpoint} has the SSI module but no verifier configured, and service ${service.id} asks for verifiable credentials: the node will deny every consumer.`,
          fields,
          once('ssi-disabled')
        )

      if (
        hasLegacySsiEntries(assetCredentials) ||
        hasLegacySsiEntries(credentials)
      )
        log.emit(
          'publish.preflight.ssi_legacy',
          capabilities.legacyFormat
            ? `Service ${service.id} is gated with the deprecated SSIpolicy format, which ${endpoint} translates for now. Use addSsiPolicyV2() instead.`
            : `Service ${service.id} is gated with the deprecated SSIpolicy format, which ${endpoint} no longer reads: it will deny every consumer. Use addSsiPolicyV2() instead.`,
          { ...fields, legacyFormat: capabilities.legacyFormat },
          once('ssi-legacy')
        )

      const level = requiredGaiaXLevel(assetCredentials, credentials)
      if (level && !capabilities.gaiaxLevels.includes(level))
        log.emit(
          'publish.preflight.gaiax_unsupported',
          `Service ${service.id} requires Gaia-X compliance at level ${level}, which ${endpoint} cannot check (${capabilities.gaiaxLevels.length ? `it checks ${capabilities.gaiaxLevels.join(', ')}` : 'it has no Gaia-X trust anchors'}): it will deny every consumer.`,
          { ...fields, level, levels: capabilities.gaiaxLevels },
          once('gaiax-unsupported')
        )
    }
  }

  /**
   * Refuses to publish onto a node whose indexer nonce is stuck
   * (`IndexerNonceState.stuck`), before the first transaction.
   * Best effort: when the node does not answer (P2P, no `providerAddress`, an older node,
   * a network error) it goes on silently. `{ checkIndexerNonce: false }` skips it.
   *
   * Indexing a nautilus asset takes two decrypt calls, with the next two nonces. When only
   * the second is not accepted (`isIndexerNonceSignable`), the nonce is not stuck yet but
   * will be after this publish, and the asset will not be indexed; that is warned about,
   * not refused.
   */
  private async assertIndexerNotStuck(
    options: PublishOptions,
    log: Logger
  ): Promise<void> {
    if (options.checkIndexerNonce === false) return

    let state: Awaited<ReturnType<OceanNodeClient['getIndexerNonceState']>>
    try {
      state = await this.node.getIndexerNonceState()
    } catch (error) {
      log.emit(
        'publish.preflight.indexer_nonce_unreadable',
        "Could not read the indexer's nonce; skipping the check.",
        { nodeUri: this.node.nodeUri, error }
      )
      return
    }

    if (!state) return
    if (state.stuck) throw new IndexerNonceStuckError(state)

    const decryptNonce = state.nextNonce + 1
    if (
      state.nodeVersion &&
      nodeAcceptsZeroByteNonce(state.nodeVersion) &&
      !isIndexerNonceSignable(state.nodeAddress, decryptNonce)
    )
      log.emit(
        'node.indexer_nonce.zero_byte_accepted',
        `The indexer of ${this.node.nodeUri} will sign its second decrypt call for this asset with nonce ${decryptNonce}, whose hash starts with a zero byte, which ocean-node before 4.2.2 refuses; the node reports version ${state.nodeVersion} (self-reported; the fix is in the OE fork), so nautilus does not warn. If this asset is not indexed, check the node's logs for 'consumer address and nonce signature mismatch'.`,
        {
          nodeUri: this.node.nodeUri,
          nodeVersion: state.nodeVersion,
          nonce: decryptNonce
        },
        // Until the nonce moves, every publish onto this node would say the same.
        { once: `${this.node.nodeUri}:${decryptNonce}` }
      )
    else if (
      !isIndexerNonceSignable(
        state.nodeAddress,
        decryptNonce,
        state.nodeVersion
      )
    )
      log.emit(
        'publish.preflight.indexer_nonce_will_stick',
        `The indexer of ${this.node.nodeUri} will sign its second decrypt call for this asset with nonce ${decryptNonce}, which the node does not accept: unless another decrypt moves the nonce first, this asset will not be indexed and the indexer nonce will be stuck until the operator advances it.`,
        { nodeUri: this.node.nodeUri, decryptNonce },
        // Until the nonce moves, every publish onto this node would say the same.
        { once: `${this.node.nodeUri}:${decryptNonce}` }
      )
  }

  /**
   * The remote store this call will use, resolved before any transaction.
   *
   * Called from `publish()`/`edit()` rather than from `writeAsset()`: it is pure
   * configuration, and there is no sense in learning it is missing only after the tokens
   * have been minted.
   */
  private requireRemoteStore(options: PublishOptions): RemoteStore {
    const remoteStore = options.remoteStore || this.options.remoteStore

    if (!remoteStore)
      throw new Error(
        'Publishing needs a remote store for the signed DDO. Pass `remoteStore` to Nautilus.create(), for example an IpfsRemoteStore or an S3RemoteStore.'
      )

    // ocean-node 4.2 resolves a remote DDO without a consumer address, and a bucket requires
    // one, so a DDO stored there would go on chain without being indexed.
    if (remoteStore instanceof NodePersistentRemoteStore)
      throw new Error(
        'NodePersistentRemoteStore cannot hold DDOs: ocean-node 4.2 does not read remote DDOs from its bucket storage, so the asset would not be indexed. Use an IpfsRemoteStore or an S3RemoteStore instead.'
      )

    return remoteStore
  }

  /**
   * Endpoint and file checks for every service, before the first transaction.
   *
   * The results are memoized on each service, so the projection in `writeAsset()` reuses
   * them instead of repeating the round trips.
   */
  private async assertServicesPublishable(
    services: NautilusService<ServiceTypes, FileTypes>[]
  ): Promise<void> {
    for (const service of services) await service.assertPublishable(this.node)
  }

  /** The signer for the DDO's credential, which is not necessarily the chain signer. */
  private resolveDdoSigner(options: PublishOptions): DdoSigner {
    return (
      options.ddoSigner ||
      this.options.ddoSigner ||
      new Eip191VcSigner(this.signer)
    )
  }

  /**
   * SHACL-validates the document before the first transaction.
   *
   * The configuration checks above catch a missing store or an unreachable endpoint, but
   * the document's own shape was only checked in `writeAsset()` — after the NFT and every
   * datatoken had been minted. A misshapen `license` or a missing `providedBy` therefore
   * cost gas and left orphaned tokens behind, which is exactly what validating locally is
   * supposed to prevent.
   *
   * The addresses are stand-ins, so this cannot be the last word: `writeAsset()` validates
   * the real document again once they exist.
   */
  private async assertValidBeforeSpend(params: {
    asset: NautilusAsset
    create: boolean
    nftAddress: string
    ddoSigner: DdoSigner
    issuer: string
  }): Promise<Record<string, unknown>> {
    const projected = params.asset.ddo.getPreflightDDO({
      create: params.create,
      chainId: this.config.chainId as number,
      nftAddress: params.nftAddress,
      datatokenAddress: PLACEHOLDER_ADDRESS
    })

    const preflight = await this.prepareAndValidateDdo(projected, params)

    // The node accepts decrypt requests up to 100 KB, so a DDO whose envelope does not fit
    // would go on chain without being indexed. The preflight document is as large as the
    // published one, so this checks the largest envelope its signature can give.
    assertDdoFitsDecryptLimit(preflight, params.issuer)
    return preflight
  }

  private async prepareAndValidateDdo(
    projected: Record<string, unknown>,
    params: { ddoSigner: DdoSigner; issuer: string; nftAddress: string }
  ): Promise<Record<string, unknown>> {
    const { ddoSigner, nftAddress } = params
    // A signer that accepts only some fields (wallet-api2 with an access token) shapes
    // the document first, so the document validated, signed and returned is one document.
    const ddo = ddoSigner.prepareDocument
      ? ddoSigner.prepareDocument(projected)
      : projected

    /**
     * The signer's identity is the *default* for `issuer`, stamped before validating,
     * signing or returning the document, so SHACL checks the exact document that gets
     * signed and `PublishResponse.ddo` reports the issuer the credential carries. Only the
     * unset case is stamped (`project()` emits `''` when no issuer was declared): a
     * deliberately declared issuer — `setIssuer()`, or the one seeded from a resolved asset
     * on edit — must reach `toCredential()`, whose mismatch guard rejects signing for
     * somebody else. Overwriting unconditionally here made that guard unreachable, so
     * `setIssuer()` looked like it worked while the signed claims said something else.
     */
    if (!ddo.issuer) ddo.issuer = params.issuer

    // The node derives the DID itself and drops a DDO whose id differs (step 16).
    assertDid(ddo.id, nftAddress, this.config.chainId)

    // Local SHACL validation, before anything is signed or written. Cheap, and it names the
    // exact failing field — the node never sees this document, so nothing else would.
    await assertValid(ddo)
    return ddo
  }

  /**
   * Builds, validates, signs, stores, verifies and writes the DDO. Shared by publish and
   * edit.
   */
  private async writeAsset(params: {
    asset: NautilusAsset
    nftAddress: string
    create: boolean
    /** The lifecycle state to write with the metadata. */
    lifecycleState: number
    remoteStore: RemoteStore
    ddoSigner: DdoSigner
    /** Resolved before the first transaction, so it is not asked for twice. */
    issuer: string
    /** The operation's logger. */
    log: Logger
  }): Promise<Omit<PublishResponse, 'nftAddress' | 'services' | 'indexed'>> {
    const {
      asset,
      nftAddress,
      create,
      lifecycleState,
      remoteStore,
      ddoSigner,
      log
    } = params

    const projected = await asset.ddo.getDDO(this.node, {
      create,
      chainId: this.config.chainId,
      nftAddress
    })
    const ddo = await this.prepareAndValidateDdo(projected, params)

    if (create)
      await waitForMetadataPermission({
        signer: this.signer,
        chainConfig: this.config,
        nftAddress
      })

    const prepared = await prepareMetadataForWrite({
      node: this.node,
      ddo,
      signer: ddoSigner,
      remoteStore,
      did: ddo.id as string
    })

    // From here the envelope is stored. A failure while no transaction can point at it
    // (before the broadcast, or after a mined revert) orphans it, so it is removed again;
    // once the transaction may be on chain it is kept.
    let sent = false
    let txHash: string | undefined
    let setMetadataTxReceipt: TransactionReceipt
    try {
      // Read the stored object back the way the node will, before the transaction, so an
      // unreadable or altered object is caught while nothing is on chain yet.
      await remoteStore.verify?.(
        prepared.storedPointer,
        prepared.written.metadataHash
      )

      setMetadataTxReceipt = await writeMetadata({
        signer: this.signer,
        chainConfig: this.config,
        nftAddress,
        nodeUri: this.config.oceanNodeUri as string,
        lifecycleState,
        prepared,
        onProgress: (progress, hash) => {
          sent = progress === 'sent'
          txHash = hash ?? txHash
        },
        logger: log
      })
    } catch (error) {
      throw await settleStoredEnvelope(error, {
        remoteStore,
        storedPointer: prepared.storedPointer,
        metadataHash: prepared.written.metadataHash,
        sent,
        ...(txHash ? { txHash } : {})
      })
    }

    return {
      ddo,
      credential: prepared.written.credential,
      stored: prepared.written.stored,
      setMetadataTxReceipt
    }
  }

  /** Sets a new fixed-rate price for a service. */
  async setServicePrice(
    asset: AssetV5,
    serviceId: string,
    newPrice: string
  ): Promise<TransactionReceipt> {
    return this.operation('setServicePrice', async (log) => {
      if (
        typeof newPrice !== 'string' ||
        Number.isNaN(Number.parseFloat(newPrice))
      )
        throw new Error('newPrice must be a numeric string, e.g. "2.5".')

      return editPrice({
        asset,
        serviceId,
        newPrice,
        chainConfig: this.config,
        signer: this.signer,
        logger: log
      })
    })
  }

  /** Changes the asset's lifecycle state on its NFT. */
  async setAssetLifecycleState(
    asset: AssetV5,
    state: AssetState
  ): Promise<TransactionReceipt | undefined> {
    return this.operation('setAssetLifecycleState', (log) =>
      this.runSetAssetLifecycleState(asset, state, log)
    )
  }

  /** `setAssetLifecycleState()`, within its operation. */
  private async runSetAssetLifecycleState(
    asset: AssetV5,
    state: AssetState,
    log: Logger
  ): Promise<TransactionReceipt | undefined> {
    const current = getLifecycleState(asset)

    if (current === state) {
      log.emit(
        'lifecycle.state.unchanged',
        `Asset ${asset.id} is already in state ${state}; nothing to do.`,
        { did: asset.id, state }
      )
      return undefined
    }

    const nftAddress = getNftAddress(asset)

    return this.withNftLock(nftAddress, () =>
      setMetadataState({
        nftAddress,
        state: state as number,
        chainConfig: this.config,
        signer: this.signer
      })
    )
  }

  /**
   * The provider-fee pair for a call: the call's own when it sets either option, else
   * `Nautilus.create`'s.
   *
   * The pair is taken as a whole, never merged field by field: a call that sets a tight
   * `maxProviderFee` must not inherit a permissive `confirmProviderFees` default. A key
   * the call sets to `undefined` counts as set, so `{ confirmProviderFees: undefined }`
   * clears the default callback.
   */
  private withProviderFeeDefaults<T extends ProviderFeeLimits>(config: T): T {
    if ('maxProviderFee' in config || 'confirmProviderFees' in config)
      return config

    return {
      ...config,
      maxProviderFee: this.options.maxProviderFee,
      confirmProviderFees: this.options.confirmProviderFees
    }
  }

  /**
   * The escrow pair for a call: the call's own when it sets `maxEscrowPayment` or
   * `confirmEscrowPayment`, else `Nautilus.create`'s. Taken as a whole, like
   * `withProviderFeeDefaults`.
   */
  private withEscrowDefaults<T extends EscrowPaymentLimits>(config: T): T {
    if ('maxEscrowPayment' in config || 'confirmEscrowPayment' in config)
      return config

    return {
      ...config,
      maxEscrowPayment: this.options.maxEscrowPayment,
      confirmEscrowPayment: this.options.confirmEscrowPayment
    }
  }

  // #endregion

  // #region access

  /**
   * Orders a service if needed and returns a one-time download URL.
   *
   * Fetch each URL before requesting the next one for the same consumer and node: two URLs
   * requested before either is fetched carry the same one-time number, so the node serves
   * the first one fetched and answers the other with HTTP 401 `nonce: … is not a valid
   * nonce` (it was replaced by the newer URL). Then call `access()` again and fetch the new
   * URL at once.
   *
   * A call reuses an order the account holds only once at least 2 more blocks are mined
   * after the block that holds it, and this one returns as soon as its order is mined. So
   * for a paid service, wait until at least 2 more blocks are mined after the purchase
   * before calling it again: sooner, it pays again. An RPC that lags behind extends that
   * wait. See the known limitations page of the docs.
   */
  async access(config: AccessConfig): Promise<AccessResult> {
    return this.operation('access', (log) =>
      access(this.withProviderFeeDefaults(config), {
        node: this.node,
        signer: this.signer,
        chainConfig: this.config,
        policySessions: this.policySessions,
        logger: log
      })
    )
  }

  // #endregion

  // #region compute

  /** Lists the node's compute environments, with their resources, limits and fees. */
  async getComputeEnvironments(): Promise<ComputeEnvironment[]> {
    return this.operation('getComputeEnvironments', () =>
      this.node.getComputeEnvironments()
    )
  }

  /** Resolves one environment by id, or the node's first. */
  async getComputeEnvironment(
    computeEnv?: string
  ): Promise<ComputeEnvironment> {
    return this.operation('getComputeEnvironment', (log) =>
      selectEnvironment(this.node, computeEnv, log)
    )
  }

  /** Starts a paid compute job: orders inputs, funds escrow, then starts. */
  async compute(config: ComputeConfig): Promise<ComputeResult> {
    return this.operation('compute', (log) =>
      compute(this.withEscrowDefaults(this.withProviderFeeDefaults(config)), {
        node: this.node,
        signer: this.signer,
        chainConfig: this.config,
        policySessions: this.policySessions,
        escrow: this.explicitEscrow,
        escrowLock: this.escrowLock,
        logger: log
      })
    )
  }

  /** Starts a free compute job. No orders, no escrow, no payment token. */
  async freeCompute(
    config: FreeComputeConfig
  ): Promise<Omit<ComputeResult, 'initializeResults' | 'orders'>> {
    return this.operation('freeCompute', (log) =>
      freeCompute(config, {
        node: this.node,
        signer: this.signer,
        chainConfig: this.config,
        policySessions: this.policySessions,
        logger: log
      })
    )
  }

  /**
   * The status of a job, or `undefined` when the node does not know it.
   *
   * `jobId` is the `<environmentHash>-<jobId>` id `compute()` and `freeCompute()` return,
   * and the job comes back under that same id. A bare id is refused: the node would answer
   * with every job of the consumer instead.
   */
  async getComputeStatus(
    config: ComputeStatusConfig
  ): Promise<NodeComputeJob | undefined> {
    return this.operation('getComputeStatus', () =>
      this.nodeFor(config.nodeUri).getComputeJob(config.jobId)
    )
  }

  /**
   * A download URL for a finished job's result: its `output` (the job's `outputs.tar`)
   * unless `resultIndex` names another.
   *
   * `undefined`, with a log line saying why, when the node does not know the job, the job
   * has not finished (no `dateFinished`) or has not listed its `output` yet, or it has no
   * such result.
   */
  async getComputeResult(
    config: ComputeResultConfig
  ): Promise<string | undefined> {
    return this.operation('getComputeResult', (log) =>
      this.runGetComputeResult(config, log)
    )
  }

  /** `getComputeResult()`, within its operation. */
  private async runGetComputeResult(
    config: ComputeResultConfig,
    log: Logger
  ): Promise<string | undefined> {
    const node = this.nodeFor(config.nodeUri)
    const result = await this.findResult(node, config)

    if ('reason' in result) {
      log.emit(
        result.retry
          ? 'compute.result.not_ready'
          : 'compute.result.unavailable',
        result.reason,
        { jobId: config.jobId },
        // A job that will not get there answers the same every time it is asked: say it
        // once per node, job and kind of reason, not on every poll. A job the node did not
        // know and that later has no output is told about twice.
        result.retry
          ? {}
          : {
              once: JSON.stringify([node.nodeUri, config.jobId, result.kind])
            }
      )
      return undefined
    }

    return node.getComputeResultUrl(result.jobId, result.index)
  }

  /**
   * Streams a finished job's result, chosen as `getComputeResult` chooses it: its `output`
   * unless `resultIndex` names another. Throws where `getComputeResult` returns
   * `undefined`.
   */
  async streamComputeResult(
    config: ComputeResultConfig
  ): Promise<ComputeResultStream> {
    return this.operation('streamComputeResult', () =>
      this.runStreamComputeResult(config)
    )
  }

  /** `streamComputeResult()`, within its operation. */
  private async runStreamComputeResult(
    config: ComputeResultConfig
  ): Promise<ComputeResultStream> {
    const node = this.nodeFor(config.nodeUri)
    const result = await this.findResult(node, config)

    if ('reason' in result) throw new Error(`[compute] ${result.reason}`)

    return node.getComputeResult(result.jobId, result.index)
  }

  /**
   * A job's algorithm logs: streamed live while the algorithm runs, and read from the
   * job's `algorithmLog` result once it has finished, since the node streams logs only
   * while the algorithm runs.
   *
   * A running job's log request waits with no timeout for the job's first output: pass
   * `signal` to stop waiting.
   *
   * Treat the job id as a secret: ocean-node 4.2.2 checks the log request's signature but
   * not that the signer owns the job, so anyone who has the id can stream a running job's
   * logs.
   */
  async getComputeLogs(
    config: ComputeLogsConfig
  ): Promise<ComputeResultStream> {
    return this.operation('getComputeLogs', () =>
      this.runGetComputeLogs(config)
    )
  }

  /** `getComputeLogs()`, within its operation. */
  private async runGetComputeLogs(
    config: ComputeLogsConfig
  ): Promise<ComputeResultStream> {
    const node = this.nodeFor(config.nodeUri)
    let job = await this.requireJob(node, config.jobId)

    if (!isJobFinished(job)) {
      try {
        return await node.getComputeLogs(job.jobId, config.signal)
      } catch (error) {
        if (config.signal?.aborted) throw error

        // The job may have finished since its status was read.
        const latest = await node.getComputeJob(job.jobId)
        if (!latest || !isJobFinished(latest)) throw error
        job = latest
      }
    }

    const index = findResultIndex(job, 'algorithmLog')

    if (index === undefined)
      throw new Error(
        `[compute] the job has finished (${jobStatus(job)}) and has no 'algorithmLog' result. Results: ${jobResults(job)}`
      )

    return node.getComputeResult(job.jobId, index)
  }

  /** Asks the node to stop a job, and returns the jobs as they stand after the request. */
  async stopCompute(config: StopComputeConfig): Promise<NodeComputeJob[]> {
    return this.operation('stopCompute', () =>
      this.nodeFor(config.nodeUri).computeStop(config.jobId, config.agreementId)
    )
  }

  /** The job, or an error saying the node does not know it. */
  private async requireJob(
    node: OceanNodeClient,
    jobId: string
  ): Promise<NodeComputeJob> {
    const job = await node.getComputeJob(jobId)

    if (!job)
      throw new Error(
        `[compute] ${nodeLabel(node.nodeUri)} does not know the job`
      )

    return job
  }

  /**
   * Finds the result `getComputeResult` and `streamComputeResult` read: `resultIndex`, or
   * the finished job's `output`. Otherwise a `reason`, with `retry` when the job may still
   * get there: it has not finished, or it is at `71` (`JobSettle`) and has not listed its
   * `output` yet.
   */
  private async findResult(
    node: OceanNodeClient,
    config: ComputeResultConfig
  ): Promise<
    | { jobId: string; index: number }
    | {
        reason: string
        retry: boolean
        /** What kind of reason, for a `once` key: each kind is said once. */
        kind?: 'unknown' | 'no-output'
      }
  > {
    if (config.resultIndex !== undefined) assertResultIndex(config.resultIndex)

    const job = await node.getComputeJob(config.jobId)

    if (!job)
      return {
        reason: `${nodeLabel(node.nodeUri)} does not know the job`,
        retry: false,
        kind: 'unknown'
      }

    const status = jobStatus(job)

    if (!isJobFinished(job))
      return { reason: `the job is not finished yet (${status})`, retry: true }

    const index = config.resultIndex ?? findResultIndex(job, 'output')

    if (index !== undefined) return { jobId: job.jobId, index }

    if (isOutputPending(job))
      return {
        reason: `the job has not listed its 'output' result yet (${status})`,
        retry: true
      }

    return {
      reason: `the job has no 'output' result (${status}); pass resultIndex to read another. Results: ${jobResults(job)}`,
      retry: false,
      kind: 'no-output'
    }
  }

  /**
   * Runs `run` as the operation `name` (`src/log/context.ts`): every event it causes, and
   * the error it throws, carry the operation's `opId`. `run` gets this instance's logger
   * bound to the operation; hand it to the functions it calls, which is how the `opId`
   * reaches their events where there is no `AsyncLocalStorage` (a browser).
   */
  private operation<T>(
    name: OperationName,
    run: (log: Logger) => Promise<T>
  ): Promise<T> {
    return runOperation(this.log, name, run)
  }

  /** A client for another node, when a job runs somewhere other than the default. */
  private nodeFor(nodeUri?: string): OceanNodeClient {
    if (!nodeUri || nodeUri === this.node.nodeUri) return this.node

    return new OceanNodeClient({
      nodeUri,
      chainId: this.config.chainId,
      auth: this.signer,
      allowInsecureTransport: this.options.allowInsecureTransport,
      requestTimeoutMs: this.options.requestTimeoutMs,
      logger: this.log
    })
  }

  // #endregion
}

/**
 * Whether two providers are one RPC: the same object, or JSON-RPC providers with the same
 * URL (ethers' `JsonRpcProvider` exposes it through `_getConnection()`).
 */
function sameRpc(a: Provider, b: Provider | null): boolean {
  if (!b) return false
  if (a === b) return true
  const urlOf = (provider: Provider) => {
    try {
      const url = (
        provider as { _getConnection?: () => { url?: unknown } }
      )._getConnection?.().url
      return typeof url === 'string' ? new URL(url).href : undefined
    } catch {
      return undefined
    }
  }
  const url = urlOf(a)
  return url !== undefined && url === urlOf(b)
}
