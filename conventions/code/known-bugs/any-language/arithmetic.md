# Arithmetic (any-language)

**A fencepost derived from a float division, tested at one scale.** 6000
divided by a 23.62 px grid box lands on exactly 254 at 600 DPI; 960 divided
by the 96 DPI box gives 253.99999999999997, and `floor` plus one is a line
short. A grid gate run only at the export DPI passes a grid that is wrong
on screen. Prevention: any count derived from division is tested at two
scales, or it is not tested. Where the count must be exact, derive it from
the integer that produced the float (millimeters, not pixels).
Tier when hit: MEDIUM. A wrong grid reached the screen past a gate that
passed it.
