/**
 * Publishing: NFT and datatoken creation, DDO signing, and writing metadata on chain.
 *
 * Two notable changes from v1:
 *
 *   - **One transaction per service instead of three.** ocean.js's
 *     `NftFactory.createNftWithDatatoken{,WithFixedRate,WithDispenser}` bundles NFT,
 *     datatoken and pricing together. v1 called `createNFT`, then `createDatatoken`, then
 *     `createFixedRate`/`createDispenser` separately.
 *   - **The DDO is signed and stored off chain.** The store holds a node-encrypted
 *     envelope and only an encrypted `{remote}` pointer goes on chain, following the
 *     enterprise-market model, so the asset carries a real issuer.
 */
import {
  type Config,
  Datatoken,
  type DatatokenCreateParams,
  type DispenserCreationParams,
  EnterpriseFeeCollectorContract,
  type FreCreationParams,
  getEventFromTx,
  Nft,
  type NftCreateData,
  NftFactory,
  type StorageObject,
  ZERO_ADDRESS
} from '@oceanprotocol/lib'
import {
  Interface,
  isError,
  parseUnits,
  type Signer,
  Transaction,
  type TransactionReceipt,
  type TransactionResponse,
  toBeHex
} from 'ethers'
import type { PublishResponse, StoredBeforeFailure } from '../@types/Publish.js'
import { type Logger, log } from '../log/logger.js'
import type {
  FileTypes,
  NautilusService,
  ServiceTypes
} from '../Nautilus/Asset/Service/NautilusService.js'
import { endSentence } from '../node/messages.js'
import type { OceanNodeClient } from '../node/OceanNodeClient.js'
import type { RemoteStore, toRemotePointer } from '../remote/RemoteStore.js'
import { redactPointer } from '../remote/redact.js'
import type { DdoSigner } from '../signing/vc.js'
import { METADATA_EVENT_TOPICS } from '../utils/contracts.js'
import { errorMessage } from '../utils/http.js'
import { getChainContracts, sameAddress } from '../utils/index.js'
import {
  guardOf,
  NonceGuardError,
  nonceRefusalOf,
  provenNeverSent,
  type SentAttempt,
  signedTransactionOf,
  withoutSignedTransaction,
  withSendFailure
} from '../utils/nonceGuard.js'
import { confirmTransaction } from '../utils/order.js'
import {
  isUsablePricingContract,
  type PricingContract
} from '../utils/pricing.js'
import {
  assertCiphertextOf,
  assertEncryptedMetadata,
  assertEncryptOption,
  assertSameNode,
  assertSignedDdo,
  assertWritableState,
  buildEnvelope,
  ENCRYPTED_METADATA_FLAGS,
  hashEnvelope,
  pointerPlaintext,
  readMetadataState
} from './envelope.js'

/** Created NFT plus the datatoken minted for one service. */
export interface CreatedTokens {
  nftAddress: string
  datatokenAddress: string
  tx: TransactionReceipt
}

/**
 * Creates the NFT, its datatoken and its pricing in one transaction.
 *
 * Which factory method is used follows the service's pricing config: no fixed rate and no
 * dispenser means the datatoken cannot be ordered, so `'free'` and `'fixed'` are the only
 * two supported schemes.
 */
export async function createNftWithService(params: {
  signer: Signer
  chainConfig: Config
  nftParams: NftCreateData
  service: NautilusService<ServiceTypes, FileTypes>
  owner: string
  /** Where this call's log events go. Default: the process-wide logger. */
  logger?: Logger
}): Promise<CreatedTokens> {
  const { signer, chainConfig, nftParams, service, owner } = params

  const factory = new NftFactory(
    chainConfig.nftFactoryAddress as string,
    signer,
    chainConfig.chainId,
    chainConfig
  )

  const datatokenParams: DatatokenCreateParams = {
    ...service.datatokenCreateParams,
    minter: owner,
    paymentCollector: owner
  }

  const pricing = service.pricing

  if (!pricing)
    throw new Error(
      `Service ${service.name || service.id} has no pricing config, so no datatoken can be created for it.`
    )

  let response: unknown

  if (pricing.type === 'fixed') {
    if (!pricing.freCreationParams)
      throw new Error(
        "Fixed pricing needs freCreationParams. Pass them to setPricing({ type: 'fixed', freCreationParams })."
      )

    const freParams: FreCreationParams = {
      ...pricing.freCreationParams,
      owner
    }

    response = await factory.createNftWithDatatokenWithFixedRate(
      nftParams,
      datatokenParams,
      freParams
    )
  } else {
    const dispenserParams: DispenserCreationParams = {
      dispenserAddress: chainConfig.dispenserAddress as string,
      maxTokens: '1',
      maxBalance: '100000000',
      withMint: true,
      allowedSwapper: ZERO_ADDRESS,
      ...pricing.dispenserParams
    }

    response = await factory.createNftWithDatatokenWithDispenser(
      nftParams,
      datatokenParams,
      dispenserParams
    )
  }

  const tx = await confirmTransaction(
    'createNftWithDatatoken',
    response,
    signer,
    chainConfig.nftFactoryAddress
  )

  const nftCreated = getEventFromTx(tx, 'NFTCreated')
  const tokenCreated = getEventFromTx(tx, 'TokenCreated')

  const nftAddress = nftCreated?.args?.newTokenAddress
  const datatokenAddress = tokenCreated?.args?.newTokenAddress

  if (!nftAddress || !datatokenAddress)
    throw new Error(
      'The bundle transaction confirmed but emitted no NFTCreated/TokenCreated events. Check that nftFactoryAddress points at a current ERC721Factory.'
    )

  ;(params.logger ?? log).emit(
    'publish.tokens.created',
    'Created the NFT and its datatoken.',
    { nftAddress, datatokenAddress, txHash: tx.hash }
  )

  return { nftAddress, datatokenAddress, tx }
}

/**
 * Creates a datatoken and its pricing on an NFT that already exists — the path for adding
 * a second service to a published asset.
 *
 * Sets `service.datatokenAddress` as soon as the datatoken exists, before its pricing is
 * created, so a pricing failure still leaves the datatoken on record
 * (`PublishIncompleteError.datatokens`) and `completePublish()` reuses it instead of minting
 * another.
 */
export async function createDatatokenForService(params: {
  signer: Signer
  chainConfig: Config
  nftAddress: string
  service: NautilusService<ServiceTypes, FileTypes>
  owner: string
}): Promise<{ datatokenAddress: string; tx: TransactionReceipt }> {
  const { signer, chainConfig, nftAddress, service, owner } = params

  if (!service.pricing)
    throw new Error(
      `Service ${service.name || service.id} has no pricing config, so no datatoken can be created for it.`
    )

  const nft = new Nft(signer, chainConfig.chainId, chainConfig)
  const datatokenParams = service.datatokenCreateParams

  let datatokenAddress: unknown
  try {
    datatokenAddress = await nft.createDatatoken(
      nftAddress,
      owner,
      owner,
      owner,
      datatokenParams.mpFeeAddress,
      datatokenParams.feeToken,
      datatokenParams.feeAmount,
      datatokenParams.cap,
      datatokenParams.name,
      datatokenParams.symbol,
      datatokenParams.templateIndex
    )
  } catch (error) {
    // ocean.js says only "Failed to send createDatatoken transaction"; the nonce guard
    // recorded why.
    throw withSendFailure(signer, error, nftAddress)
  }

  if (typeof datatokenAddress !== 'string')
    throw new Error('createDatatoken did not return a datatoken address.')

  service.datatokenAddress = datatokenAddress

  const tx = await createPricingForDatatoken({
    signer,
    chainConfig,
    datatokenAddress,
    service,
    owner
  })

  return { datatokenAddress, tx }
}

/**
 * Creates the fixed-rate exchange or dispenser for an existing datatoken, from the
 * service's pricing config. Used for new datatokens and by `completePublish()` for one
 * whose pricing failed. Not exported from the package.
 */
export async function createPricingForDatatoken(params: {
  signer: Signer
  chainConfig: Config
  datatokenAddress: string
  service: NautilusService<ServiceTypes, FileTypes>
  owner: string
}): Promise<TransactionReceipt> {
  const { signer, chainConfig, datatokenAddress, service, owner } = params
  const pricing = service.pricing

  if (!pricing)
    throw new Error(
      `Service ${service.name || service.id} has no pricing config, so datatoken ${datatokenAddress} cannot be priced.`
    )

  const datatoken = new Datatoken(signer, chainConfig.chainId, chainConfig)

  let response: unknown

  if (pricing.type === 'fixed') {
    if (!pricing.freCreationParams)
      throw new Error('Fixed pricing needs freCreationParams.')

    const freParams = { ...pricing.freCreationParams, owner }

    // ocean.js's `Datatoken.createFixedRate` forwards fixedRate/marketFee raw to the
    // contract, while the first-service path (`NftFactory.getFreCreationParams`) converts
    // both with the datatoken's decimals. Convert here the same way, so both publish paths
    // create identical exchanges — without this, a rate of '10' became 1e-17 tokens.
    response = await datatoken.createFixedRate(datatokenAddress, owner, {
      ...freParams,
      fixedRate: parseUnits(
        freParams.fixedRate,
        freParams.datatokenDecimals
      ).toString(),
      marketFee: parseUnits(
        freParams.marketFee,
        freParams.datatokenDecimals
      ).toString()
    })
  } else {
    // Defaults and any user-supplied overrides are in human units, matching the
    // first-service path.
    const dispenserParams = {
      maxTokens: '1',
      maxBalance: '100000000',
      withMint: true,
      allowedSwapper: ZERO_ADDRESS,
      ...pricing.dispenserParams
    }

    // Same raw-forwarding gap as above: `Datatoken.createDispenser` passes
    // maxTokens/maxBalance straight through, while the first-service path
    // (`NftFactory.createNftWithDatatokenWithDispenserTx`) converts both to 18-decimal
    // units. Convert at the call boundary so overrides stay human-readable.
    response = await datatoken.createDispenser(
      datatokenAddress,
      owner,
      chainConfig.dispenserAddress as string,
      {
        ...dispenserParams,
        maxTokens: parseUnits(dispenserParams.maxTokens, 18).toString(),
        maxBalance: parseUnits(dispenserParams.maxBalance, 18).toString()
      }
    )
  }

  return confirmTransaction('createPricing', response, signer, datatokenAddress)
}

/**
 * Refuses new pricing that nautilus could not read or sell from, before any transaction.
 *
 * The exchange or dispenser must be one nautilus uses (see `isUsablePricingContract`).
 * On a `FixedPriceEnterprise` the base token must be one its `EnterpriseFeeCollector`
 * allows. The collector comes from Ocean's address data for the chain's own
 * `FixedPriceEnterprise`, else from the exchange's `enterpriseFeeCollector()`; the
 * chain's `FixedPrice` is not asked. The chain's own is refused without a collector, any
 * other exchange is then not checked.
 */
export async function assertPricingUsable(params: {
  signer: Signer
  chainConfig: Config
  services: NautilusService<ServiceTypes, FileTypes>[]
}): Promise<void> {
  const { signer, chainConfig, services } = params
  const chain = getChainContracts(Number(chainConfig.chainId))
  const checked = new Map<string, Promise<boolean>>()
  const collectors = new Map<string, Promise<string | undefined>>()

  const usable = async (
    kind: PricingContract,
    address: string,
    name: string | undefined
  ) => {
    try {
      return await isUsablePricingContract(
        kind,
        address,
        chainConfig,
        signer,
        chain
      )
    } catch (error) {
      throw new Error(
        `Service ${name}: ${endSentence(errorMessage(error))} Nothing was sent.`
      )
    }
  }

  for (const service of services) {
    const name = service.name || service.id
    const pricing = service.pricing

    if (pricing?.type === 'free') {
      const dispenser =
        (pricing.dispenserParams as { dispenserAddress?: string } | undefined)
          ?.dispenserAddress ?? chainConfig.dispenserAddress

      if (dispenser && !(await usable('dispenser', dispenser, name)))
        throw new Error(
          `Service ${name} would get its dispenser on ${dispenser}, which is not this chain's Dispenser, the config's dispenserAddress or a dispenser the config's Router approves. nautilus could not order from it. Nothing was sent. For a custom deployment, set dispenserAddress or routerFactoryAddress in the config.`
        )
      continue
    }

    const fre = pricing?.type === 'fixed' && pricing.freCreationParams
    if (!fre) continue

    if (!(await usable('exchange', fre.fixedRateAddress, name)))
      throw new Error(
        `Service ${name} would get its exchange on ${fre.fixedRateAddress}, which is not this chain's FixedPrice, FixedPriceEnterprise, the config's fixedRateExchangeAddress or an exchange the config's Router approves. nautilus could not price or order it. Nothing was sent. For a custom deployment, set fixedRateExchangeAddress or routerFactoryAddress in the config.`
      )

    if (sameAddress(fre.fixedRateAddress, chain.fixedPrice)) continue

    const token = fre.baseTokenAddress
    const fixedPrice = chain.fixedPrice
      ? `the chain's FixedPrice (${chain.fixedPrice})`
      : undefined
    const chainEnterprise = sameAddress(
      fre.fixedRateAddress,
      chain.fixedPriceEnterprise
    )
    let collector = chainEnterprise ? chain.enterpriseFeeCollector : undefined

    if (!collector) {
      const exchangeKey = fre.fixedRateAddress.toLowerCase()
      let read = collectors.get(exchangeKey)

      if (!read) {
        read = enterpriseFeeCollectorOf(signer, fre.fixedRateAddress)
        collectors.set(exchangeKey, read)
      }

      try {
        collector = await read
      } catch (error) {
        throw new Error(
          `Could not read whether exchange ${fre.fixedRateAddress} of service ${name} is a FixedPriceEnterprise with a base-token allowlist: ${endSentence(errorMessage(error))} Nothing was sent.`
        )
      }
    }

    if (!collector) {
      if (!chainEnterprise) continue

      throw new Error(
        `Service ${name} is priced on FixedPriceEnterprise ${fre.fixedRateAddress}, but neither Ocean's address data for chain ${chainConfig.chainId} nor the exchange names an EnterpriseFeeCollector, so base token ${token} cannot be checked. Nothing was sent. Use another fixedRateAddress${fixedPrice ? `, such as ${fixedPrice}` : ''}.`
      )
    }

    const key = `${collector}|${token}`.toLowerCase()
    let allowed = checked.get(key)

    if (!allowed) {
      allowed = new EnterpriseFeeCollectorContract(
        collector,
        signer,
        chainConfig.chainId,
        chainConfig
      ).isTokenAllowed(token)
      checked.set(key, allowed)
    }

    let result: boolean
    try {
      result = await allowed
    } catch (error) {
      throw new Error(
        `Could not read whether EnterpriseFeeCollector ${collector} allows base token ${token} for service ${name}: ${endSentence(errorMessage(error))} Nothing was sent.`
      )
    }

    if (!result)
      throw new Error(
        `Service ${name} is priced in base token ${token} on FixedPriceEnterprise ${fre.fixedRateAddress}, but its EnterpriseFeeCollector (${collector}) does not allow that token. The exchange would be created, but every purchase would revert. Nothing was sent. Use a base token the collector allows${fixedPrice ? `, or set fixedRateAddress to ${fixedPrice}. The config's fixedRateExchangeAddress defaults to FixedPriceEnterprise, so pricing that takes it from the config lands here` : ''}.`
      )
  }
}

const ENTERPRISE_EXCHANGE = new Interface([
  'function enterpriseFeeCollector() view returns (address)'
])

/** The exchange's `enterpriseFeeCollector()`, or `undefined` for an exchange without one. */
async function enterpriseFeeCollectorOf(
  signer: Signer,
  exchange: string
): Promise<string | undefined> {
  let result: string

  try {
    result = await signer.call({
      to: exchange,
      data: ENTERPRISE_EXCHANGE.encodeFunctionData('enterpriseFeeCollector')
    })
  } catch (error) {
    if (isError(error, 'CALL_EXCEPTION')) return undefined
    throw error
  }

  let collector: unknown
  try {
    ;[collector] = ENTERPRISE_EXCHANGE.decodeFunctionResult(
      'enterpriseFeeCollector',
      result
    )
  } catch {
    return undefined
  }

  return collector === ZERO_ADDRESS ? undefined : String(collector)
}

/**
 * Thrown by `publish()` when it fails after the NFT was minted, so the NFT exists without
 * metadata. Pass `nftAddress` and the same asset to `Nautilus.completePublish()` to finish
 * the publish on that NFT instead of minting a new one.
 */
export class PublishIncompleteError extends Error {
  readonly nftAddress: string
  /**
   * The datatokens created before the failure, including one whose pricing then failed.
   * `completePublish()` finds them on the NFT and reuses them.
   */
  readonly datatokens: string[]
  /**
   * Set when the envelope had been stored: what became of it. With `cleanup: 'kept'` the
   * metadata transaction was sent and may have been mined, so the NFT may have metadata
   * after all.
   */
  readonly stored?: StoredBeforeFailure

  constructor(nftAddress: string, datatokens: string[], cause?: unknown) {
    const stored = storedOf(cause)
    const reason = cause instanceof Error ? cause.message : String(cause)

    super(
      stored?.cleanup === 'kept'
        ? `Publishing NFT ${nftAddress} failed after its metadata transaction${stored.txHash ? ` ${stored.txHash}` : ''} was sent: ${endSentence(reason)} The transaction may still be mined. Wait until it is mined or dropped before calling completePublish() with this nftAddress and the same asset${stored.txHash ? ' (pass { metadataTxHash: error.stored.txHash })' : ''}: it refuses an NFT that already has metadata, and while that transaction or any other transaction of the signer is still pending.`
        : `Publishing stopped after NFT ${nftAddress} was created, so it has no metadata yet: ${endSentence(reason)} Call completePublish() with this nftAddress and the same asset to finish it.`,
      { cause }
    )
    this.name = 'PublishIncompleteError'
    this.nftAddress = nftAddress
    this.datatokens = datatokens
    if (stored) this.stored = stored
  }
}

/** The `stored` record a write failure carries, if any. */
function storedOf(error: unknown): StoredBeforeFailure | undefined {
  const stored = (error as { stored?: unknown } | null | undefined)?.stored

  return stored && typeof stored === 'object' && 'cleanup' in stored
    ? (stored as StoredBeforeFailure)
    : undefined
}

/**
 * Decides what happens to an envelope that was stored for a write that then failed, and
 * records it on the error as `error.stored`. Not exported from the package.
 *
 * - `sent: false`: no metadata transaction can point at the object: it was never broadcast,
 *   or it was mined and reverted. It is removed with `RemoteStore.remove()`, best effort: a
 *   failing or missing `remove()` is reported in `stored`, never instead of the original
 *   error.
 * - `sent: true`: the transaction may have been mined and the object may be what the NFT
 *   now points at. It is kept.
 *
 * Never throws: `remove()` is attempted even when the pointer cannot be copied for the
 * report. Returns the error to throw: the original one (with `stored` and a note in its
 * message), or an `Error` wrapping a thrown non-object.
 *
 * `txHash`, when known, is the metadata transaction's hash, recorded as `stored.txHash`.
 */
export async function settleStoredEnvelope(
  error: unknown,
  params: {
    remoteStore: RemoteStore
    storedPointer: StorageObject
    metadataHash: string
    sent: boolean
    txHash?: string
  }
): Promise<unknown> {
  const { remoteStore, storedPointer, metadataHash, sent, txHash } = params

  const target: Error =
    error instanceof Error
      ? error
      : new Error(errorMessage(error), { cause: error })

  const stored: StoredBeforeFailure = {
    pointer: reportablePointer(storedPointer),
    metadataHash,
    cleanup: 'kept',
    ...(txHash ? { txHash } : {})
  }
  let note: string

  if (sent) {
    note = `The metadata transaction${txHash ? ` ${txHash}` : ''} was sent but not confirmed, so it may have been mined: the stored envelope was kept (error.stored). Check the NFT before removing it.`
  } else if (!remoteStore.remove) {
    stored.cleanup = 'not-removed'
    stored.removeError = 'the remote store has no remove()'
    note =
      'No transaction points at the envelope it had stored, but the store has no remove(): delete it yourself (error.stored.pointer).'
  } else {
    try {
      await remoteStore.remove(storedPointer)
      stored.cleanup = 'removed'
      note =
        'The envelope it had stored was removed again, since no transaction points at it (error.stored).'
    } catch (removeError) {
      stored.cleanup = 'not-removed'
      stored.removeError = errorMessage(removeError).slice(0, 300)
      note = `No transaction points at the envelope it had stored, but removing it failed (${stored.removeError}): delete it yourself (error.stored.pointer).`
    }
  }

  try {
    Object.assign(target, { stored })
    target.message = `${target.message} ${note}`
  } catch {
    // A frozen error keeps its message; `stored` is best effort too.
  }

  return target
}

/**
 * The stored pointer, redacted, for `error.stored`. A pointer `redactPointer` cannot copy
 * (a BigInt or a cycle from a custom store) is reported by its type alone, so the report
 * never leaks a secret and never stops the cleanup.
 */
function reportablePointer(pointer: StorageObject): StorageObject {
  try {
    return redactPointer(pointer)
  } catch {
    const type = (pointer as { type?: unknown } | null | undefined)?.type

    return {
      type: typeof type === 'string' ? type : 'unknown'
    } as unknown as StorageObject
  }
}

/**
 * Thrown by `publish()`, `completePublish()` and `edit()` when another `MetadataCreated` or
 * `MetadataUpdated` for the same NFT landed in the same block as this one.
 *
 * ocean-node indexes only the first metadata event of an asset per block and ignores the
 * rest, so the chain and the index now disagree. The transaction was mined: `published`
 * carries the full result. Write again (`edit()`) to resolve it.
 */
export class MetadataConflictError extends Error {
  readonly published: PublishResponse
  /** The other metadata transactions for the NFT in that block. */
  readonly conflictingTxIds: string[]
  /** Whether this transaction came first in the block, so it is the one the node keeps. */
  readonly indexedFirst: boolean

  constructor(
    published: PublishResponse,
    conflictingTxIds: string[],
    indexedFirst: boolean
  ) {
    const { setMetadataTxReceipt: receipt, nftAddress } = published

    super(
      `Metadata transaction ${receipt.hash} for NFT ${nftAddress} landed in block ${receipt.blockNumber} together with ${conflictingTxIds.join(', ')}. ocean-node indexes only the first metadata event of an asset per block, so ${indexedFirst ? 'it keeps this one and ignores the other, and the chain now shows metadata the index does not have' : 'it ignores this one and keeps the earlier one'}. Write the metadata again with edit(); the result is on error.published.`
    )
    this.name = 'MetadataConflictError'
    this.published = published
    this.conflictingTxIds = conflictingTxIds
    this.indexedFirst = indexedFirst
  }
}

export interface WrittenMetadata {
  /** The node-encrypted `{ remote }` pointer written on chain. */
  metadata: string
  /** `0x` + sha256 of the stored envelope, as the node recomputes it. */
  metadataHash: string
  /** Always `0x02`: nautilus never writes plaintext metadata. */
  flags: number
  credential: { jwt: string; issuer: string }
  /**
   * The `{ remote }` pointer the node decrypts, **redacted**: an S3 `secretAccessKey`,
   * `url` header values, and a URL's user name, password, query values and fragment read
   * `'<redacted>'`.
   */
  pointer: ReturnType<typeof toRemotePointer>
  /**
   * What the remote store holds: the pointer it returned (for IPFS, `{ type, hash }`
   * with the CID), redacted like `pointer`, and the hash of the envelope behind it. Enough
   * to verify, unpin or `remove()`.
   */
  stored: { pointer: StorageObject; metadataHash: string }
  /** The node that encrypted the envelope and the pointer; it must be the one on chain. */
  encryptedBy: string
}

/**
 * What `writeMetadata()` needs: the result to hand back, plus what must never be handed
 * back. Not exported from the package.
 */
export interface PreparedWrite {
  /** Redacted, safe to return. */
  written: WrittenMetadata
  /** The pointer exactly as stored and encrypted, secrets included. */
  storedPointer: StorageObject
  /** The JSON the node encrypted into `written.metadata`. */
  pointerPlaintext: string
}

/**
 * Signs the DDO, stores it as an encrypted envelope, and prepares the encrypted pointer.
 *
 * Two node encryptions: one for the envelope's content and one for the `{ remote }`
 * pointer. Nothing readable goes to the store or on chain: each ciphertext is checked
 * against the plaintext nautilus sent.
 *
 * The hash is computed client-side over the stored envelope. Note the trade-off: the
 * ocean-cli path writes the whole DDO and takes the hash from the node's own
 * `Aquarius.validate`, which is node-authoritative. Here the node never sees the document
 * before it is written, which is exactly why `publish()` runs ddo-js's local SHACL
 * validation first, and why it reads the stored object back (`RemoteStore.verify`) before
 * the transaction.
 *
 * The pointers in the result are redacted. Writing it on chain is internal to
 * `Nautilus.publish()`/`completePublish()`/`edit()`.
 */
export async function prepareMetadata(params: {
  node: OceanNodeClient
  ddo: Record<string, unknown>
  signer: DdoSigner
  remoteStore: RemoteStore
  did: string
}): Promise<WrittenMetadata> {
  return (await prepareMetadataForWrite(params)).written
}

/** `prepareMetadata()`, keeping what `writeMetadata()` needs. Not exported from the package. */
export async function prepareMetadataForWrite(params: {
  node: OceanNodeClient
  ddo: Record<string, unknown>
  signer: DdoSigner
  remoteStore: RemoteStore
  did: string
}): Promise<PreparedWrite> {
  const { node, ddo, signer, remoteStore, did } = params

  assertEncryptOption(params)

  const credential = await signer.sign(ddo)
  assertSignedDdo(credential.jwt, ddo)

  const envelope = await buildEnvelope(node, credential.jwt)
  const metadataHash = hashEnvelope(envelope)

  const stored = await remoteStore.put(envelope, { did })

  let pointer: ReturnType<typeof pointerPlaintext>
  let plaintext: string
  let metadata: string
  try {
    pointer = pointerPlaintext(stored)
    plaintext = JSON.stringify(pointer)
    metadata = assertCiphertextOf(
      'pointer',
      await node.encrypt(pointer),
      plaintext
    )
  } catch (error) {
    // Stored, but no transaction can point at it yet.
    throw await settleStoredEnvelope(error, {
      remoteStore,
      storedPointer: stored,
      metadataHash,
      sent: false
    })
  }

  // Redacted once (one debug event), and copied, so the two fields stay independent.
  const redacted = redactPointer(pointer.remote)

  return {
    written: {
      metadata,
      metadataHash,
      flags: ENCRYPTED_METADATA_FLAGS,
      credential,
      pointer: { remote: redacted },
      stored: { pointer: structuredClone(redacted), metadataHash },
      encryptedBy: node.nodeUri
    },
    // The snapshot that was validated and encrypted, not the store's live object.
    storedPointer: pointer.remote,
    pointerPlaintext: plaintext
  }
}

/**
 * Where the metadata transaction got to, for the caller's cleanup of the stored envelope:
 *
 * - `'sent'`: it may have reached the chain, so the NFT may point at the envelope.
 * - `'reverted'`: it was mined and reverted, or another transaction with the same nonce
 *   took its place, so it changed no metadata and nothing points at the envelope.
 */
export type MetadataWriteProgress = 'sent' | 'reverted'

/**
 * ethers error codes that mean the transaction was never broadcast: the wallet refused to
 * sign it, or the signer or the RPC refused it before accepting it. Any other failure of
 * the send (a timeout, a network or server error, a custom signer's own error) may come
 * after the broadcast, so it counts as sent. A refusal for the nonce
 * (`REPLACEMENT_UNDERPRICED`, `NONCE_EXPIRED`, "already known") is none of them: the same
 * transaction may be the one already on chain, which only `provenNotWritten()` rules out.
 */
const NOT_BROADCAST_CODES = [
  'ACTION_REJECTED',
  'INSUFFICIENT_FUNDS',
  'INVALID_ARGUMENT',
  'UNSUPPORTED_OPERATION'
] as const

/**
 * The hash of a transaction a failed `sendTransaction()` had already handed to the chain,
 * if its error names one.
 *
 * ethers' `JsonRpcSigner.sendTransaction` (a `BrowserProvider` wallet, any JSON-RPC account)
 * sends `eth_sendTransaction`, receives the hash, and then polls `getTransaction` for it.
 * When that polling gives up, with `INVALID_ARGUMENT` (more than ten times) or
 * `UNSUPPORTED_OPERATION` among others, it throws that error with
 * `info.sendTransactionHash` set: the transaction is out and may be mined, although the code
 * alone reads like a refusal. A custom signer's error may carry the hash as
 * `transactionHash` or `hash` instead.
 */
function sentTransactionHash(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined

  const { info, transactionHash, hash } = error as {
    info?: { sendTransactionHash?: unknown } | null
    transactionHash?: unknown
    hash?: unknown
  }

  return [info?.sendTransactionHash, transactionHash, hash].find(
    (value): value is string => typeof value === 'string' && value !== ''
  )
}

/**
 * Whether a failed send certainly never reached the chain: an error with a refusal code
 * and no transaction hash. A hash means the RPC accepted the transaction, whatever the
 * code, so it counts as sent.
 *
 * One `UNSUPPORTED_OPERATION` is no refusal either: "provider destroyed; cancelled
 * request". ethers' `JsonRpcApiProvider` also raises it for a request that had already
 * reached the RPC when the provider was destroyed, dropping the answer, so the transaction
 * may be out without a hash on the error.
 */
function neverBroadcast(error: unknown): boolean {
  if (sentTransactionHash(error)) return false

  if (
    isError(error, 'UNSUPPORTED_OPERATION') &&
    /provider destroyed/i.test(error.shortMessage ?? error.message)
  )
    return false

  return NOT_BROADCAST_CODES.some((code) => isError(error, code))
}

/**
 * Writes the metadata pointer onto the NFT. Not exported from the package: it only takes
 * what `prepareMetadataForWrite()` produced.
 *
 * `onProgress('sent')` runs once the transaction may have reached the chain, and
 * `onProgress('reverted')` once it is known to have changed nothing. A failure before
 * `'sent'`, or after `'reverted'`, means no transaction points at the envelope, which is
 * what lets the caller remove it safely. The second argument is the transaction's hash,
 * when known.
 *
 * A transaction the wallet sped up (ethers' `TRANSACTION_REPLACED` with
 * `reason: 'repriced'`: same call, higher fee) counts as this one: a successful replacement
 * returns its receipt, a reverted one is reported as a revert.
 *
 * The transaction is built with ocean.js (`Nft.setMetadataTx`: permission read, gas
 * estimate) and sent with `signer.sendTransaction`, so a wallet rejection, a mined revert
 * and a lost receipt can be told apart. ocean.js's own `setMetadata` returns `null` for all
 * three. On a confidential chain (`config.sdk === 'oasis'`), ocean.js wraps the signer so
 * the transaction is encrypted; that wrapper is internal to ocean.js, so there the send
 * stays with `Nft.setMetadata`, and the transaction counts as sent once it returns.
 */
export async function writeMetadata(params: {
  signer: Signer
  chainConfig: Config
  nftAddress: string
  nodeUri: string
  lifecycleState: number
  prepared: PreparedWrite
  onProgress?: (progress: MetadataWriteProgress, txHash?: string) => void
  /** Where this call's log events go. Default: the process-wide logger. */
  logger?: Logger
}): Promise<TransactionReceipt> {
  const { signer, chainConfig, nftAddress, nodeUri, lifecycleState } = params
  const prepared = params.prepared.written

  // The last line of defence: whatever produced `prepared`, nothing readable goes on
  // chain, and the indexer can follow what does.
  assertEncryptedMetadata(prepared, params.prepared.pointerPlaintext)
  assertSameNode(nodeUri, prepared.encryptedBy)
  assertWritableState(lifecycleState, 'the requested state')

  const publisher = await signer.getAddress()

  const nft = new Nft(signer, chainConfig.chainId, chainConfig)

  assertWritableState(
    await readMetadataState(nft, nftAddress),
    `NFT ${nftAddress}`
  )

  const logger = params.logger ?? log
  logger.emit('publish.metadata.sending', 'Sending the metadata transaction.', {
    nftAddress,
    lifecycleState,
    flags: prepared.flags
  })

  const args = [
    nftAddress,
    publisher,
    lifecycleState,
    nodeUri,
    '',
    toBeHex(prepared.flags),
    prepared.metadata,
    prepared.metadataHash
  ] as const

  if (chainConfig.sdk === 'oasis') {
    // ocean.js builds the transaction first, which throws on failure (nothing sent), then
    // sends it through its confidential signer and waits, returning `null` for any failure
    // after that: a rejection, a revert or a lost receipt alike. So once it returns, the
    // transaction may have been mined.
    const response = await nft.setMetadata(...args)
    params.onProgress?.('sent', hashOf(response))

    return confirmTransaction('setMetadata', response, signer, nftAddress)
  }

  // Throws before anything is sent: the permission read or the gas estimate failed.
  const request = await nft.setMetadataTx(...args)

  // Where to look for this write's metadata event, should the send be refused for its nonce.
  const fromBlock = await currentBlock(signer)

  let response: TransactionResponse
  try {
    response = await signer.sendTransaction(request)
  } catch (error) {
    // Thrown straight to here, not swallowed by ocean.js: nothing else reads the record.
    guardOf(signer)?.sends.forget(error)

    const refused = refusedAttempts(error)
    if (refused) {
      const { attempts } = refused
      // A send whose transactions are not all known cannot be proven unsent.
      const proven =
        refused.complete &&
        (await provenNotWritten({
          signer,
          publisher,
          attempts,
          nftAddress,
          metadataHash: prepared.metadataHash,
          fromBlock
        }))
      logger.emit(
        'publish.metadata.nonce_refused',
        proven
          ? 'The metadata transaction was refused for its nonce and is proven never mined: the stored envelope can go.'
          : 'The metadata transaction was refused for its nonce, and it cannot be proven that it was never mined: the stored envelope is kept.',
        {
          nftAddress,
          attempts: attempts.map((attempt) => attempt.hash),
          proven
        }
      )
      if (!proven) params.onProgress?.('sent', attempts.at(-1)?.hash)
    } else if (!neverBroadcast(error))
      params.onProgress?.('sent', sentTransactionHash(error))

    throw withoutSignedTransaction(error)
  }
  params.onProgress?.('sent', response.hash)
  guardOf(signer)?.sends.settle(response.hash)

  let receipt: TransactionReceipt | null
  let sped: TransactionReceipt | undefined
  try {
    receipt = await response.wait()
  } catch (error) {
    sped = repricedReceipt(error)

    if (sped) {
      logger.emit(
        'publish.metadata.replaced',
        'The metadata transaction was replaced in the wallet; the replacement was mined.',
        { sent: response.hash, mined: sped.hash, txHash: sped.hash }
      )
      receipt = sped
    } else {
      const unchanged = unchangedBy(error)
      if (!unchanged) throw error

      params.onProgress?.('reverted', response.hash)
      throw new Error(
        `setMetadata transaction ${response.hash} ${unchanged}, so it did not change the metadata of NFT ${nftAddress}.`,
        { cause: error }
      )
    }
  }

  if (!receipt)
    throw new Error(
      `setMetadata transaction ${response.hash} was submitted but never confirmed.`
    )

  // A custom signer's `wait()` may hand back a reverted receipt instead of throwing, and
  // ethers hands over a sped-up replacement's receipt without checking its status.
  if (receipt.status === 0) {
    params.onProgress?.('reverted', receipt.hash)
    const which = sped
      ? `${response.hash}, sped up as ${receipt.hash},`
      : receipt.hash
    throw new Error(
      `setMetadata transaction ${which} was mined in block ${receipt.blockNumber} but reverted, so it did not change the metadata of NFT ${nftAddress}.`
    )
  }

  return receipt
}

/**
 * The signed transactions of a send refused for its nonce: the nonce guard's attempts, or
 * the one an ethers refusal carries (none when it carries none), and whether they are all
 * the transactions the send may have broadcast (`complete`). `undefined` when the failure
 * is not a refusal for the nonce.
 */
function refusedAttempts(
  error: unknown
): { attempts: SentAttempt[]; complete: boolean } | undefined {
  if (error instanceof NonceGuardError)
    return { attempts: error.attempts, complete: error.attemptsComplete }
  if (!nonceRefusalOf(error)) return undefined

  const raw = signedTransactionOf(error)
  try {
    const decoded = raw ? Transaction.from(raw) : undefined
    return decoded?.hash
      ? {
          attempts: [{ hash: decoded.hash, nonce: decoded.nonce }],
          complete: true
        }
      : { attempts: [], complete: false }
  } catch {
    return { attempts: [], complete: false }
  }
}

/**
 * Whether a metadata write refused for its nonce provably changed nothing, so its envelope
 * can be removed: (a) none of its transactions known on two reads (the second through the
 * `verificationProvider` when configured), (b) the publisher's mined count at each
 * provider's finalized block past their nonces, so other transactions used them for good
 * (a nonce used only in unfinalized blocks can come free again in a reorg; an RPC without
 * a `finalized` block proves nothing), and (c) no `MetadataCreated`/`MetadataUpdated` of
 * the NFT carrying this `metadataHash` since just before the send. (c) is read from each
 * provider up to a block it names (`toBlock` its head, not `'latest'`, which a
 * load-balanced RPC may answer from a backend further behind), at or above its finalized
 * block: so the logs cover the block that used each nonce. Anything not proven, including
 * a read that fails, keeps the envelope.
 */
async function provenNotWritten(params: {
  signer: Signer
  publisher: string
  attempts: SentAttempt[]
  nftAddress: string
  metadataHash: string
  fromBlock?: number
}): Promise<boolean> {
  const provider = params.signer.provider
  const { fromBlock, attempts, publisher } = params
  if (!provider || fromBlock === undefined || !attempts.length) return false

  const second = guardOf(params.signer)?.verificationProvider

  if (
    !(await provenNeverSent({
      provider,
      second,
      address: publisher,
      attempts
    }))
  )
    return false

  const highest = Math.max(...attempts.map((attempt) => attempt.nonce))
  const hash = params.metadataHash.replace(/^0x/i, '').toLowerCase()

  try {
    for (const each of new Set([provider, second ?? provider])) {
      // Read first: a block at or below it, read afterwards, is final. A nonce used only
      // above it can come free again in a reorg, and the metadata transaction mine.
      const finalized = (await each.getBlock('finalized'))?.number
      if (typeof finalized !== 'number') return false
      const head = await each.getBlockNumber()
      if (head < fromBlock || head < finalized) return false
      if ((await each.getTransactionCount(publisher, finalized)) <= highest)
        return false

      const logs = await each.getLogs({
        address: params.nftAddress,
        fromBlock,
        toBlock: head,
        topics: [METADATA_EVENT_TOPICS]
      })
      if (logs.some((entry) => entry.data.toLowerCase().includes(hash)))
        return false
    }
    return true
  } catch {
    return false
  }
}

/** The latest block number, or `undefined` when it cannot be read. */
async function currentBlock(signer: Signer): Promise<number | undefined> {
  try {
    return await signer.provider?.getBlockNumber()
  } catch {
    return undefined
  }
}

/** A transaction hash on whatever a send returned, if it has one. */
function hashOf(value: unknown): string | undefined {
  const hash = (value as { hash?: unknown } | null | undefined)?.hash

  return typeof hash === 'string' && hash !== '' ? hash : undefined
}

/**
 * The receipt of the replacement when the wallet sped the transaction up: ethers' `wait()`
 * throws `TRANSACTION_REPLACED` with `reason: 'repriced'` (same `to`, `data` and `value`,
 * higher fee) and the mined replacement's `receipt`. The replacement carries this exact
 * metadata, so its receipt stands in for this one's. `undefined` for any other error, or
 * a receipt whose status says neither success nor revert.
 */
function repricedReceipt(error: unknown): TransactionReceipt | undefined {
  if (!isError(error, 'TRANSACTION_REPLACED') || error.reason !== 'repriced')
    return undefined

  const receipt = error.receipt as TransactionReceipt | null | undefined

  return receipt && (receipt.status === 1 || receipt.status === 0)
    ? receipt
    : undefined
}

/**
 * How a transaction left the metadata unchanged, from the error ethers' `wait()` threw: it
 * was mined and reverted, or another transaction with the same nonce and different data
 * took its place (`cancelled`). `undefined` when it may have changed it. A sped-up
 * (`'repriced'`) replacement is handled by `repricedReceipt()` first.
 */
function unchangedBy(error: unknown): string | undefined {
  if (isError(error, 'CALL_EXCEPTION') && error.receipt?.status === 0)
    return `was mined in block ${error.receipt.blockNumber} but reverted`

  if (
    isError(error, 'TRANSACTION_REPLACED') &&
    error.cancelled &&
    error.reason !== 'repriced'
  )
    return `was replaced by ${error.hash}`

  return undefined
}

/**
 * Refuses, before any transaction, a signer without the NFT permissions a write needs:
 * `updateMetadata` for the metadata transaction, and `deployERC20` when datatokens or their
 * pricing will be created. Not exported from the package.
 *
 * Pricing an existing datatoken needs the NFT's role too, not one of the datatoken's own:
 * `ERC20Template.createFixedRate`/`createDispenser` are `onlyERC20Deployer`, which asks the
 * datatoken's NFT for `getPermissions(sender).deployERC20` (or its owner), and ocean.js's
 * `Datatoken.createFixedRate`/`createDispenser` first check `isDatatokenDeployer`, which
 * reads the same NFT permission. A datatoken's own roles (minter, payment manager) do not
 * gate pricing.
 */
export async function assertNftPermissions(params: {
  signer: Signer
  chainConfig: Config
  nftAddress: string
  deployDatatokens: boolean
  operation: string
}): Promise<void> {
  const { signer, chainConfig, nftAddress, deployDatatokens, operation } =
    params

  const address = await signer.getAddress()
  const permissions = await new Nft(
    signer,
    chainConfig.chainId,
    chainConfig
  ).getNftPermissions(nftAddress, address)

  const missing = [
    ...(permissions?.updateMetadata ? [] : ['updateMetadata']),
    ...(deployDatatokens && !permissions?.deployERC20 ? ['deployERC20'] : [])
  ]

  if (missing.length)
    throw new Error(
      `${operation}: ${address} lacks the ${missing.join(' and ')} permission on NFT ${nftAddress}, so the write would revert. Nothing was sent. The NFT's owner can grant it (addToMetadataList, addToCreateERC20List).`
    )
}

/**
 * Waits for the publisher to hold `updateMetadata` permission on a freshly created NFT.
 *
 * The factory grants it in the creation transaction, but on several chains the read lags
 * the write by a block or two, and `setMetadata` reverts in the gap.
 */
export async function waitForMetadataPermission(params: {
  signer: Signer
  chainConfig: Config
  nftAddress: string
  attempts?: number
  intervalMs?: number
}): Promise<void> {
  const { signer, chainConfig, nftAddress } = params
  const attempts = params.attempts ?? 30
  const intervalMs = params.intervalMs ?? 1000

  const nft = new Nft(signer, chainConfig.chainId, chainConfig)
  const address = await signer.getAddress()

  for (let attempt = 0; attempt < attempts; attempt++) {
    const permissions = await nft.getNftPermissions(nftAddress, address)

    if (permissions?.updateMetadata) return

    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }

  throw new Error(
    `${address} still has no updateMetadata permission on ${nftAddress} after ${attempts} attempts. The NFT may not have been created by this account.`
  )
}
