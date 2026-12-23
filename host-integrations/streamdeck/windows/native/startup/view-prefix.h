#pragma once

// Copy complete position-independent instructions until the absolute jump fits.
size_t view_prefix_length(const BYTE* bytes, size_t available) {
    size_t end = 0;
    while (end < 14) {
        size_t n = end;
        if (available - n >= 4 && bytes[n] == 0xf3 && bytes[n+1] == 0x0f && bytes[n+2] == 0x1e && bytes[n+3] == 0xfa) {
            end += 4; continue;
        }
        if (n >= available) return 0;
        bool operand16 = false, wide = false;
        if (bytes[n] == 0x66 || bytes[n] == 0xf2 || bytes[n] == 0xf3) {operand16 = bytes[n] == 0x66; ++n;}
        if (n < available && bytes[n] >= 0x40 && bytes[n] <= 0x4f) {wide = (bytes[n] & 8) != 0; ++n;}
        if (n >= available) return 0;
        const BYTE opcode = bytes[n++];
        if ((opcode >= 0x50 && opcode <= 0x57) || opcode == 0x90) {end = n; continue;}
        if (opcode >= 0xb8 && opcode <= 0xbf) {
            n += wide ? 8 : operand16 ? 2 : 4;
            if (n > available || n > 32) return 0;
            end = n; continue;
        }
        size_t immediate = 0;
        switch (opcode) {
        case 0x89: case 0x8b: case 0x8d: case 0x31: case 0x33: case 0x85: break;
        case 0x83: case 0xc6: immediate = 1; break;
        case 0x81: case 0xc7: immediate = operand16 && !wide ? 2 : 4; break;
        case 0x0f:
            if (n >= available) return 0;
            switch (bytes[n++]) {
            case 0x10: case 0x11: case 0x28: case 0x29: case 0x6f: case 0x7f: case 0x1f: break;
            default: return 0;
            }
            break;
        default: return 0;
        }
        if (n >= available) return 0;
        const BYTE modrm = bytes[n++], mode = modrm >> 6, base = modrm & 7;
        if ((opcode == 0xc6 || opcode == 0xc7) && (modrm & 0x38)) return 0;
        if (mode != 3) {
            if (mode == 0 && base == 5) return 0;
            if (base == 4) {
                if (n >= available) return 0;
                const BYTE sib = bytes[n++];
                if (mode == 0 && (sib & 7) == 5) n += 4;
            }
            n += mode == 1 ? 1 : mode == 2 ? 4 : 0;
        }
        n += immediate;
        if (n > available || n > 32) return 0;
        end = n;
    }
    return end;
}
