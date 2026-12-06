import * as Y from "yjs";
export function merge(previous, update) {
  const doc = new Y.Doc();
  const inserted = [];
  const inspect = (bytes, incoming) => {
    let reader;
    const decoded = Y.decodeUpdateV2(bytes,class extends Y.UpdateDecoderV1 {
      constructor(decoder){super(decoder);reader=decoder;}
    });
    if(reader.pos!==bytes.length)throw Error();
    let length = 0;
    if (decoded.structs.length > 20000 || decoded.ds.clients.size > 32) throw Error();
    const clients = new Set();
    for (const struct of decoded.structs) {
      clients.add(struct.id.client);
      length += struct.length;
      if (length > 200000 || clients.size > 32) throw Error();
      if (struct instanceof Y.GC) continue;
      if (!(struct instanceof Y.Item) || struct.parentSub !== null ||
        (typeof struct.parent === "string" && struct.parent !== "body") ||
        !(struct.content instanceof Y.ContentString || struct.content instanceof Y.ContentDeleted)) throw Error();
      if (incoming && struct.content instanceof Y.ContentString) inserted.push(struct.content.str);
    }
  };
  previous = new Uint8Array(previous);
  inspect(previous, false);
  Y.applyUpdate(doc, previous);
  if (update) {
    update = new Uint8Array(update);
    inspect(update,true);
    Y.applyUpdate(doc,update);
  }
  // Pending out-of-order structures would bypass canonical text/lineage validation.
  if (doc.store.pendingStructs || doc.store.pendingDs || doc.store.clients.size > 32 ||
      [...doc.share.keys()].some(key=>key!=="body")) throw Error();
  const body=doc.getText("body");
  if (body.toDelta().some(delta=>typeof delta.insert!=="string" || delta.attributes) || body.length>100000 || doc.getSubdocs().size) throw Error();
  // A canonical stored state must not retain hidden deleted plaintext. Inspect
  // the complete Yjs store rather than only the visible text or latest update.
  let noHiddenText = true;
  for (const structs of doc.store.clients.values())
    for (const struct of structs)
      if (struct instanceof Y.Item && struct.deleted && struct.content instanceof Y.ContentString) noHiddenText = false;
  const encoded=Y.encodeStateAsUpdate(doc);
  if(encoded.byteLength>262144) throw Error();
  inspect(encoded, false);
  const result = { bytes: encoded.buffer, text: JSON.stringify({ content: body.toString(), inserted, noHiddenText }) };
  doc.destroy();
  return result;
}
globalThis.mergeSharedUpdate = merge;
