#!/bin/bash
# Run the Buzz command as Marley. The key goes straight from its file to the program; it is never shown.
export BUZZ_RELAY_URL=https://beast.tailbc1fe3.ts.net:8453
BUZZ_PRIVATE_KEY=$(sed -nE 's/.*nsec:[[:space:]]*(nsec1[0-9a-z]+).*/\1/p' /c/Paperclip/Agents/Marley/buzz-identity.txt | head -1); export BUZZ_PRIVATE_KEY
exec "/c/Users/Buggly/AppData/Local/Buzz Foundation/bin/buzz" "$@"
