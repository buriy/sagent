[English](export.md)

# Установка sagent 0.1.0

## ACP v2

Выполните `make package-acp`. В `dist/` появятся локальное описание пакета `sagent.json`, общий архив `sagent-0.1.0.tar.gz` и контрольная сумма SHA-256. Для размещения в сети задайте при сборке HTTPS-адрес в `ARCHIVE_URL`. Для x86-64 и ARM64 используется один код JavaScript. См. [системные требования](../README.RU.md).

В Linux проверьте архив командой `sha256sum -c sagent.sha256`, в macOS — `shasum -a 256 -c sagent.sha256`. Загрузите описание вместе с архивом или распакуйте архив в пустой каталог и запустите `bin/sagent-acp` по абсолютному пути.

Настройте [профили](README.RU.md) на исполнителе. Задайте уникальный `SAGENT_SCOPE` для каждой беседы. Ограничьте выбор начального каталога через `SAGENT_WORKDIR`. Доступ к файлам ограничивайте правами ОС. После `session/new` клиент получает доступные профили в `configOptions`. Первое сообщение закрепляет выбор.

## Плагин BB

Добавьте установленные команды sagent в `PATH` хоста BB. Проверьте сумму архива плагина по его файлу `.sha256`. Для установки в BB 0.50.1 с Plugin SDK 0.6.157 выполните следующие команды.

```sh
tar -xzf sagent-bb-0.1.0.tar.gz
npm ci --prefix provider-screen --ignore-scripts --no-audit --no-fund
bb plugin install "$PWD/provider-screen" --yes
bb plugin list --json
```

Оставьте распакованный каталог на месте. В списке ожидается sagent со статусом `running`. Идентификаторы плагина `provider-screen` и провайдера `screen` сохраняют привязку существующих чатов.
