#!/usr/bin/env python3
"""Entry point: python decrypt.py --vault <index clone> --data <data clones...> --out <dir>"""
import sys

from repovault_decrypt.cli import main

sys.exit(main())
