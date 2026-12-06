import * as p0f from 'haraka-plugin-p0f'
import { P0FClient } from 'haraka-plugin-p0f'

const client = new P0FClient('/tmp/.p0f_socket')
const answer: Promise<p0f.P0FResult | null> = client.query('192.0.2.1')
client.shutdown()

const hooks: Array<(...args: any[]) => unknown> = [
  p0f.register,
  p0f.start_p0f_client,
  p0f.query_p0f,
  p0f.add_p0f_header,
  p0f.shutdown,
]

// @ts-expect-error query takes an IP string
client.query(42)

export { answer, hooks }
