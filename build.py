import json
html = open('src/app.html').read()
seed = json.load(open('seed.json'))
src = open('src/worker.src.js').read()
out = src.replace('__HTML__', json.dumps(html)).replace('__SEED__', json.dumps(seed, ensure_ascii=False))
open('worker.js', 'w').write(out)
print('worker.js', len(out), 'bytes')
