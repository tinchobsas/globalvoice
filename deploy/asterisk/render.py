#!/usr/bin/env python3
"""Genera la config de Asterisk desde las plantillas y un archivo de variables (KEY=valor).

Uso (como root): python3 render.py <archivo .env> <carpeta destino>
Nunca imprime valores: solo los nombres que faltan. Los archivos generados quedan 0640.
Las credenciales de Anura se toman de ANURA_USERNAME/ANURA_PASSWORD/ANURA_DOMAIN/ANURA_PROXY, o de
Usuario/Password/Domain/Outbound proxy (el formato en que las entrega Anura).
ANURA_REGISTER=false no registra en Anura (otro Asterisk ya tiene el registro: Anura manda las llamadas
al último que se registró); las salientes siguen saliendo, se autentican en cada INVITE.
"""
import os, re, shutil, sys

here = os.path.dirname(os.path.abspath(__file__))
env_file, dest = sys.argv[1], sys.argv[2]
kv = {}
for line in open(env_file, encoding='utf-8'):
    m = re.match(r'^\s*([^#=]+?)\s*=\s*(.*?)\s*$', line)
    if m:
        kv[m.group(1)] = m.group(2).strip('"\'')

aliases = {'ANURA_USERNAME': 'Usuario', 'ANURA_PASSWORD': 'Password', 'ANURA_DOMAIN': 'Domain', 'ANURA_PROXY': 'Outbound proxy'}
defaults = {'ANURA_REGISTER': 'true', 'ASTERISK_SIP_PORT': '5070', 'ASTERISK_RTP_START': '20100', 'ASTERISK_RTP_END': '20299', 'LIVEKIT_TARGET': ''}
values = {}
for key in ['ANURA_REGISTER', 'ANURA_USERNAME', 'ANURA_PASSWORD', 'ANURA_DOMAIN', 'ANURA_PROXY', 'LIVEKIT_SIP_HOST', 'ASTERISK_SIP_PORT', 'ASTERISK_RTP_START', 'ASTERISK_RTP_END', 'LIVEKIT_TARGET']:
    values[key] = os.environ.get(key) or kv.get(key) or kv.get(aliases.get(key, ''), '') or defaults.get(key, '')
values['LIVEKIT_SIP_IP'] = values['LIVEKIT_SIP_HOST'].rsplit(':', 1)[0]

missing = [k for k in ['ANURA_USERNAME', 'ANURA_PASSWORD', 'ANURA_DOMAIN', 'ANURA_PROXY', 'LIVEKIT_SIP_HOST'] if not values[k]]
if missing:
    sys.exit('faltan: ' + ', '.join(missing))

os.umask(0o027)
for name in ['pjsip.conf', 'extensions.conf', 'rtp.conf']:
    text = open(os.path.join(here, name + '.template'), encoding='utf-8').read()
    text = re.sub(r'\{\{(\w+)\}\}', lambda m: values[m.group(1)], text)
    if name == 'pjsip.conf' and values['ANURA_REGISTER'].lower() in ('false', '0', 'no', 'off'):
        text, n = re.subn(r'\[anura\]\ntype=registration\n.*?\n\n', '', text, flags=re.S)
        if n != 1:
            sys.exit('no se encontró el bloque de registro en pjsip.conf.template')
        print('sin registro en Anura (ANURA_REGISTER=false)')
    out = os.path.join(dest, name)
    with open(out, 'w', encoding='utf-8') as f:
        f.write(text)
for name in ['modules.conf']:
    shutil.copyfile(os.path.join(here, name), os.path.join(dest, name))
print('config generada en', dest)
