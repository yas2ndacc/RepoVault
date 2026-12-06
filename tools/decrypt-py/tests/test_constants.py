from repovault_decrypt import FORMAT_NAME, FORMAT_VERSION, RVC1_MAGIC


def test_constants_match_ts_core():
    # Must stay in sync with packages/core/src/index.ts.
    assert FORMAT_NAME == "repovault"
    assert FORMAT_VERSION == 1
    assert RVC1_MAGIC == b"RVC1"
