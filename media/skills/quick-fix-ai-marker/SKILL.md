---
name: quick-fix-ai-marker
description: Применяет исправление по AI-маркеру 1С:Кента (из фонового анализа) через edit_file и снимает маркер.
allowed-tools: read_file edit_file delete_markers 1c_get_object
---

# Применение AI-исправления по маркеру

Примени исправление по замечанию AI-ревью в файле `${file_path}` на строке `${line}`.

## Данные маркера
- ID маркера: `${marker_id}`
- Сообщение: `${problem_messages}`
- Детали: `${marker_details}`
- Рекомендуемое действие: `${action_prompt}`

## Порядок работы
1. Прочитай контекст вокруг строки `${line}` через `read_file`.
2. Примени аккуратное исправление через `edit_file`.
3. После успешного применения правки удали маркер `${marker_id}` через `delete_markers`.
4. Кратко подтверди результат.
