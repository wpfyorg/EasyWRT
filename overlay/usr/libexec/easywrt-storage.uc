#!/usr/bin/ucode
'use strict';
import { storage } from 'cortex.storage';
if (ARGV[0] != 'restore' && ARGV[0] != 'checkpoint' && ARGV[0] != 'clear' && ARGV[0] != 'seal') exit(1);
let result = storage(ARGV[0]);
if (result.error) exit(1);
