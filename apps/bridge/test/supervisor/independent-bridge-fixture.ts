// The phone recovery host in the stdio-only launch fixture outlives the query and holds its own connection.
import { Bridge } from '../../src/bridge.ts'

const create = Bridge.create.bind(Bridge)
Bridge.create = (options) => create({ ...options, independentOfMain: true })
