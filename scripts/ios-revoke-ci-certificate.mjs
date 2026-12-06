// Archiving on a fresh runner creates an Apple Development certificate, and the
// account stops issuing them once too many exist, so each run revokes its own.
// Only certificates found in this runner's keychain are revoked.
import { execFileSync } from 'node:child_process'
import { sign } from 'node:crypto'
import { readFileSync } from 'node:fs'

const { KEY_ID, ISSUER_ID, ASC_KEY_PATH } = process.env
const api = 'https://api.appstoreconnect.apple.com/v1/certificates'

function token() {
  const now = Math.floor(Date.now() / 1000)
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url')
  const header = encode({ alg: 'ES256', kid: KEY_ID, typ: 'JWT' })
  const claims = encode({
    iss: ISSUER_ID,
    iat: now,
    exp: now + 120,
    aud: 'appstoreconnect-v1',
  })
  const unsigned = `${header}.${claims}`
  const signature = sign('sha256', Buffer.from(unsigned), {
    key: readFileSync(ASC_KEY_PATH),
    dsaEncoding: 'ieee-p1363',
  })
  return `${unsigned}.${signature.toString('base64url')}`
}

const local = execFileSync(
  'security',
  ['find-certificate', '-a', '-c', 'Apple Development', '-p'],
  { encoding: 'utf8' },
)
  .match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)
  .map((pem) => pem.replace(/-----[A-Z ]+-----|\s/g, ''))

const headers = { authorization: `Bearer ${token()}` }
const list = await fetch(`${api}?limit=200`, { headers })
if (!list.ok) throw new Error(`Listing certificates: ${await list.text()}`)
const created = (await list.json()).data.filter((certificate) =>
  local.includes(certificate.attributes.certificateContent),
)
if (created.length === 0)
  throw new Error('None of the certificates on this runner is on the account')

for (const { id, attributes } of created) {
  const revoked = await fetch(`${api}/${id}`, { method: 'DELETE', headers })
  if (!revoked.ok) throw new Error(`Revoking ${id}: ${await revoked.text()}`)
  console.log(`Revoked ${attributes.name}, serial ${attributes.serialNumber}`)
}
