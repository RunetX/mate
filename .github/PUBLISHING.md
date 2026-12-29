# Выпуск Кента в Visual Studio Marketplace

Команда запускает [publish.yml](workflows/publish.yml) в GitHub Actions. Укажите версию из `package.json` ветки `main`.

```powershell
gh workflow run publish.yml --repo RunetX/mate --ref main -f version=0.11.2 -f publish=true
```

Для проверки без публикации уберите `-f publish=true`. Обычный push выпуск не запускает. В [списке запусков](https://github.com/RunetX/mate/actions/workflows/publish.yml) выберите нужный запуск. Артефакт `kent-vsix` содержит оба VSIX и их контрольные суммы.

## Однократная настройка

1. В [настройках окружений GitHub](https://github.com/RunetX/mate/settings/environments) создайте окружение `marketplace`. В **Deployment branches and tags** разрешите развёртывание только из ветки `main`. Это ограничит доступ к публикации при изменении workflow в других ветках.
2. Откройте [кабинет SemenTian](https://marketplace.visualstudio.com/manage/publishers/SemenTian) под учётной записью с доступом к издателю. В разделе **Trusted Publishing → Create** укажите следующие значения и сохраните политику.

| Поле | Значение |
| --- | --- |
| Policy name | Kent release |
| Repository owner | `RunetX` |
| Repository | `mate` |
| Workflow | `publish.yml` |
| Environment | `marketplace` |

При публикации [Marketplace проверяет удостоверение GitHub Actions](https://github.com/microsoft/vscode-vsce#trusted-publishing). Создавать PAT и сохранять секреты в репозитории не требуется.

## Как проходит выпуск

Сборка в Windows использует `package-lock.json` Кента и зафиксированный в workflow коммит Развертки. Обновляйте этот коммит при переходе на другую версию утилиты. Перед отправкой проверяются типы, тесты, эталоны EDT, состав пакетов и SHA-256. Проверки с установленным VS Code и одноразовой базой 1С остаются [локальными](../docs/development.md).

Только задание `publish` запрашивает краткосрочный доступ по OIDC. Оно скачивает готовые пакеты текущего запуска, сверяет контрольные суммы и вызывает `vsce` 4 отдельно от сборщика Кента. Если загрузилась только одна платформа, повторите это задание для того же запуска. Ключ `--skip-duplicate` оставляет уже опубликованную версию для этой платформы без изменений.
