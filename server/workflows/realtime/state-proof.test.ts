import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import * as crdt from "./crdt";

const hash = (value:string) => createHash("sha256").update(value,"utf8").digest("hex");
const encoded = (doc:Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");

test("shared state proof returns only a digest after a canonical full-state check", async()=>{
  const doc=new Y.Doc();
  try {
    doc.getText("body").insert(0,"합성 공개 문서\n첨부 없음");
    const inspect=(crdt as any).inspectSharedState;
    expect(typeof inspect).toBe("function");
    const proof=await inspect(encoded(doc));
    expect(proof).toEqual({contentHash:hash(doc.getText("body").toString()),canonical:true,noHiddenText:true});
    expect(JSON.stringify(proof)).not.toContain("합성 공개 문서");
  } finally {doc.destroy();}
});

test("state proof rejects historical retained plaintext, malformed bytes and noncanonical encoding", async()=>{
  const doc=new Y.Doc({gc:false});
  try {
    const body=doc.getText("body");body.insert(0,"synthetic deleted secret");body.delete(0,body.length);
    const inspect=(crdt as any).inspectSharedState;
    expect(typeof inspect).toBe("function");
    const proof=await inspect(encoded(doc));
    expect(proof.canonical).toBe(false);
    await expect(inspect("not base64!garbage")).rejects.toThrow("INVALID_SHARED_UPDATE");
  } finally {doc.destroy();}
});
