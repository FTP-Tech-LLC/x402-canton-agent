"""Craft negative-test proposals for the party signer (stdlib only, run with python3 -I).

Input/output: base64 SignedTopologyTransaction files as convert.mjs authorize-to-proposal writes them
  SignedTopologyTransaction { bytes transaction = 1; ...; bool proposal = 3 }
  transaction = UntypedVersionedMessage { bytes data = 1; int32 version = 2 }
  data = TopologyTransaction v30 { op = 1; serial = 2; TopologyMapping mapping = 3 }
  TopologyMapping { PartyToParticipant party_to_participant = 9 }
  PartyToParticipant { party = 1; threshold = 2; repeated HostingParticipant participants = 3; keys = 6 }
  HostingParticipant { participant_uid = 1; permission = 2; onboarding = 3 }

  v30 and v31 (UntypedVersionedMessage.version 30 / 31) are both handled.
  dup-mapping <in> <extra-uid> <out>   a second `mapping` field (one Confirmation host <extra-uid>) placed
                                       before the real one: last-wins decoders see only the real mapping,
                                       protobuf merge semantics append <extra-uid> to the hosts
  extra-host <in> <extra-uid> <out>    one more Confirmation host <extra-uid> in the single mapping
  wrap <generate.json> - <out>         GenerateTransactions answer -> proposal file
  set-threshold <reading> <n> <out>    a forged current-mapping reading with threshold <n>
"""
import base64
import sys

LEN, VARINT = 2, 0
CONFIRMATION = 2


def read_varint(b, i):
    shift = n = 0
    while True:
        c = b[i]
        i += 1
        n |= (c & 0x7F) << shift
        shift += 7
        if not c & 0x80:
            return n, i


def varint(n):
    out = bytearray()
    while True:
        c = n & 0x7F
        n >>= 7
        out.append(c | (0x80 if n else 0))
        if not n:
            return bytes(out)


def fields(b):
    i, out = 0, []
    while i < len(b):
        key, i = read_varint(b, i)
        num, wire = key >> 3, key & 7
        if wire == VARINT:
            v, i = read_varint(b, i)
        elif wire == LEN:
            n, i = read_varint(b, i)
            v, i = b[i:i + n], i + n
        else:
            raise ValueError(f"unsupported wire type {wire}")
        out.append((num, wire, v))
    return out


def enc(num, wire, v):
    key = varint((num << 3) | wire)
    return key + (varint(v) if wire == VARINT else varint(len(v)) + bytes(v))


def join(fs):
    return b"".join(enc(*f) for f in fs)


def one(fs, num):
    hits = [f for f in fs if f[0] == num]
    if len(hits) != 1:
        raise ValueError(f"field {num} appears {len(hits)} times")
    return hits[0][2]


ACTIVE = 4  # v31 HostingParticipant.HostingState


def hosting(uid, version):
    """A Confirmation host: v30 {uid=1, permission=2}; v31 also state=3 (Active)."""
    fs = [(1, LEN, uid.encode()), (2, VARINT, CONFIRMATION)]
    return join(fs + ([(3, VARINT, ACTIVE)] if version == 31 else []))


def rewrap(signed, new_data):
    """Replace the TopologyTransaction bytes inside a SignedTopologyTransaction, keeping everything else."""
    sf = fields(signed)
    tf = fields(one(sf, 1))
    tf = [(n, w, new_data) if n == 1 else (n, w, v) for n, w, v in tf]
    return join([(n, w, join(tf)) if n == 1 else (n, w, v) for n, w, v in sf])


def main():
    cmd, src, uid, dst = sys.argv[1:5]
    if cmd == "set-threshold":  # a current-mapping reading (UntypedVersionedMessage v30) with another threshold
        n = int(uid)
        outer = base64.b64decode(open(src).read().strip())
        uf = fields(outer)
        data = one(uf, 1)
        df = fields(data)
        mf = fields(one(df, 3))
        pf = [(f, w, n) if f == 2 else (f, w, v) for f, w, v in fields(one(mf, 9))]
        mapping = join([(f, w, join(pf)) if f == 9 else (f, w, v) for f, w, v in mf])
        new_data = join([(f, w, mapping) if f == 3 else (f, w, v) for f, w, v in df])
        open(dst, "w").write(base64.b64encode(join([(f, w, new_data) if f == 1 else (f, w, v) for f, w, v in uf])).decode() + "\n")
        return
    if cmd == "wrap":  # GenerateTransactions JSON -> proposal file {transaction = 1; proposal = 3}
        import json
        tx = base64.b64decode(json.load(open(src))["generatedTransactions"][0]["serializedTransaction"])
        open(dst, "w").write(base64.b64encode(enc(1, LEN, tx) + enc(3, VARINT, 1)).decode() + "\n")
        return
    signed = base64.b64decode(open(src).read().strip())
    uvm = fields(one(fields(signed), 1))
    data = one(uvm, 1)
    version = one(uvm, 2)
    df = fields(data)
    ptp = one(fields(one(df, 3)), 9)
    party = one(fields(ptp), 1)
    if cmd == "dup-mapping":
        evil = enc(9, LEN, join([(1, LEN, party), (3, LEN, hosting(uid, version))]))
        new_data = enc(3, LEN, evil) + data
    elif cmd == "extra-host":
        # canonical: the new host goes right after the last participants entry
        pf = fields(ptp)
        last = max(i for i, f in enumerate(pf) if f[0] == 3)
        pf = pf[:last + 1] + [(3, LEN, hosting(uid, version))] + pf[last + 1:]
        mapping = enc(9, LEN, join(pf))
        new_data = join([(n, w, mapping) if n == 3 else (n, w, v) for n, w, v in df])
    else:
        sys.exit(f"unknown command {cmd}")
    open(dst, "w").write(base64.b64encode(rewrap(signed, new_data)).decode() + "\n")


if __name__ == "__main__":
    main()
