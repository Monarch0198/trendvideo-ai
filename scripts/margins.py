"""Offline estimate. Run python3 scripts/margins.py > docs/margins.md from repo root."""
import json
import re
from decimal import Decimal as D, ROUND_CEILING, ROUND_HALF_UP
from pathlib import Path

html = Path('public/index.html').read_text()
table = re.search(r'const prices = (\{[\s\S]*?\n  \});', html)[1]
prices = json.loads(re.sub(r'^\s*(\w+):', r'"\1":', table, flags=re.M))
names = {'standard':'Стандарт', 'animate':'Оживление', 'custom':'Премиум'}
fx, fee, tax, margin, storage = map(D, ['95','0.04','0.04','0.05','0.02'])


def money(n):
    return str(n.quantize(D('0.01'), rounding=ROUND_HALF_UP)).replace('.',',')


print(f"""# Экономика одного заказа

Расчётный сценарий, без подключения к кассе или MixMedia. Цены для покупателя взяты из каталога.
Письменные ставки поставщика умножаются на секунды с округлением вверх до 0,001 USD.

Допущения для расчёта

- Доллар стоит {fx} ₽. Это условный курс закупки, актуальный курс не проверен.
- Комиссия Робокассы {fee:.0%} и налог {tax:.0%} от полной цены. Предполагается НПД для поступлений от физических лиц. Подтвердить по договору и налоговому статусу.
- Хранение одного файла до 50 МБ на неделю оценено в {money(storage)} ₽ при указанном курсе. См. [расчёт R2](launch-review.md).
- Из выручки дополнительно откладываем {margin:.0%} на финансовые риски. Это предположение для планирования. Реальный общий буфер счёта в системе задаётся отдельно и не списывается с каждого заказа.
- Остаток = цена минус генерация, комиссия, налог, хранение и резерв. Постоянные расходы, Worker, D1, операторы, реклама, стоимость возвратов и разница курсов пополнения требуют отдельного бюджета.
- Предел курса вычислен при фиксированном рублёвом расходе на хранение. Выше него расчётный остаток отрицателен. Суммы в рублях, кроме столбцов USD и курса. Округление отображения выполняется в конце.

| Режим | с | Качество | Цена | USD | Генерация | Касса | Налог | Хранение | Запас | Все расходы с запасом | Остаток | Предел ₽/USD |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|""")
assert sum(map(len,prices.values())) == 26
for mode,name in names.items():
    for key,price in prices[mode].items():
        seconds,quality = key.split('-')
        rates = ['0.06195','0.1302'] if mode=='custom' else ['0.01144','0.026']
        cost = (D(seconds)*D(rates[quality=='720p'])).quantize(D('0.001'), rounding=ROUND_CEILING)
        expenses = [cost*fx, price*fee, price*tax, storage, price*margin]
        total = sum(expenses)
        limit = (price-sum(expenses[1:]))/cost
        detail = ' | '.join(map(money, expenses+[total,price-total,limit]))
        print(f'| {name} | {seconds} | {quality} | {price} | {cost} | {detail} |')
