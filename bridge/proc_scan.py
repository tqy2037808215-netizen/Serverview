print('__SV_PROCESS_INFO__')
for value in sys.argv[1].split(',')[:1024]:
    if value.isascii() and value.isdigit() and 0 < len(value) <= 9 and int(value) > 0:
        print(json.dumps(read_task(int(value)), ensure_ascii=True, separators=(',', ':')))
print('__SV_PROCESS_END__')
