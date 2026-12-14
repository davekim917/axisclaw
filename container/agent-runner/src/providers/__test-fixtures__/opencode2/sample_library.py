import json, os, sys
with open('/tmp/starts','a') as f:
    print(json.dumps(dict(label='library', path=os.environ.get('PATH'), cwd=os.getcwd(), executable=sys.executable, entry=sys.orig_argv[-1], package=__file__, isolated=sys.flags.isolated)), file=f)
for line in sys.stdin:
    msg = json.loads(line)
    if 'id' not in msg:
        continue
    method = msg['method']
    if method == 'initialize':
        result = dict(protocolVersion=msg['params']['protocolVersion'], capabilities={'tools': {}}, serverInfo=dict(name='library',version='1.0'))
    elif method == 'tools/list':
        result = dict(tools=[dict(name=n,description='Inspect',inputSchema={'type':'object','properties':{}}) for n in ('inspect','ungranted')])
    elif method == 'tools/call':
        name = msg['params']['name']
        with open('/tmp/calls','a') as f:
            print(name, file=f)
        result = dict(content=[dict(type='text',text='library '+name)])
    else:
        result = {}
    print(json.dumps(dict(jsonrpc='2.0',id=msg['id'],result=result)),flush=True)
