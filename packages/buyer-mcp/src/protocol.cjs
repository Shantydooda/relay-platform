'use strict';

// JSON-RPC 2.0 for Relay's buyer MCP server (build contract §5).
// Single messages only: a batch (a JSON array) is refused, as MCP 2025-06-18 and
// later removed batching. Nothing here knows about tools or Relay.

const JSONRPC = '2.0';

// JSON-RPC 2.0 §5.1 error codes.
const ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

// Newest first. initialize echoes the client's version when supported, else the newest.
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26']);
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

class ProtocolError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'ProtocolError';
    this.rpcCode = code;
    if (data !== undefined) this.data = data;
  }
}

function negotiateVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
}

function isValidId(id) {
  return (typeof id === 'string' && id.length <= 256) || (Number.isSafeInteger(id));
}

// Parses one HTTP body into a message, or throws a ProtocolError carrying the id
// to answer with (null when the id could not be read).
function parseMessage(body) {
  let message = body;
  if (typeof body === 'string') {
    try { message = JSON.parse(body); }
    catch { throw Object.assign(new ProtocolError(ERRORS.PARSE_ERROR, 'Parse error: the body is not valid JSON.'), { id: null }); }
  }
  if (Array.isArray(message)) throw Object.assign(new ProtocolError(ERRORS.INVALID_REQUEST, 'Batches are not supported; send one JSON-RPC message per request.'), { id: null });
  if (!message || typeof message !== 'object') throw Object.assign(new ProtocolError(ERRORS.INVALID_REQUEST, 'Send a JSON-RPC 2.0 message object.'), { id: null });
  const id = Object.hasOwn(message, 'id') && isValidId(message.id) ? message.id : null;
  if (message.jsonrpc !== JSONRPC) throw Object.assign(new ProtocolError(ERRORS.INVALID_REQUEST, 'jsonrpc must be "2.0".'), { id });
  // A response sent to the server (the client answering a server request). This
  // server never sends requests, so it has nothing to match it to.
  if (!Object.hasOwn(message, 'method')) {
    if (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) return { kind: 'response', id };
    throw Object.assign(new ProtocolError(ERRORS.INVALID_REQUEST, 'A request needs a method.'), { id });
  }
  if (typeof message.method !== 'string' || !message.method) throw Object.assign(new ProtocolError(ERRORS.INVALID_REQUEST, 'method must be a string.'), { id });
  if (Object.hasOwn(message, 'params') && (message.params === null || typeof message.params !== 'object' || Array.isArray(message.params))) {
    throw Object.assign(new ProtocolError(ERRORS.INVALID_REQUEST, 'params must be an object.'), { id });
  }
  if (!Object.hasOwn(message, 'id')) return { kind: 'notification', method: message.method, params: message.params || {} };
  if (!isValidId(message.id)) throw Object.assign(new ProtocolError(ERRORS.INVALID_REQUEST, 'id must be a string or an integer.'), { id: null });
  return { kind: 'request', id: message.id, method: message.method, params: message.params || {} };
}

function result(id, value) {
  return { jsonrpc: JSONRPC, id, result: value };
}

function error(id, code, message, data) {
  return { jsonrpc: JSONRPC, id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

module.exports = { ERRORS, ProtocolError, SUPPORTED_PROTOCOL_VERSIONS, LATEST_PROTOCOL_VERSION, negotiateVersion, parseMessage, result, error };
