"""test_b imports mod_b. Its deps are exactly mod_b and itself."""
from mod_b import shout


def test_b():
    assert shout("ok") == "OK"
