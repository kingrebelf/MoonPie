"""Library of the `train` worker. Modules without a GPU dependency (formats, rewards, metrics, presets, gguf, data_io)
import nothing heavy, so the unit tests and the worker's start stay fast; runner/export/sampling import Unsloth lazily.
"""
