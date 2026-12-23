"""Parameter tuning: catalog, validation, HYY import and dynamics model I/O.

Ported from ``litearm-tool-stm32`` (``litetool/param_catalog.py``,
``tuning_guide.py``, ``params_io.py``, ``model_io.py``, ``hyy_config.py`` at
commit ``8c95e95``).  The catalog data is bilingual (zh/en) and served to the
UI, so the daemon and the page validate against one table.
"""
