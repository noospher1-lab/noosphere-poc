# Тесты, написанные до 04.12.2026, читают граф без входа. Закрытый режим
# (умолчание на проде) проверяет tests/test_members_only.py.
import os

os.environ.setdefault("NOOSPHERE_MEMBERS_ONLY", "0")
