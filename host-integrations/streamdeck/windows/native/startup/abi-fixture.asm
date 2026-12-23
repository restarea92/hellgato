option casemap:none
EXTERN FixtureCompareTarget:PROC
EXTERN FixtureViewTarget:PROC
EXTERN FixtureSingleInsertTarget:PROC
EXTERN FixtureGuiInsertTarget:PROC
PUBLIC FixtureCompareSite
PUBLIC FixtureCompareCaller
PUBLIC FixtureModelGateSite
PUBLIC FixtureGuiGateSite
.code
FixtureCompareCaller PROC FRAME
    sub rsp, 28h
    .allocstack 28h
    .endprolog
    mov r8d, 9
FixtureCompareSite::
    call FixtureCompareTarget
    add rsp, 28h
    ret
FixtureCompareCaller ENDP
FixtureViewFactory PROC FRAME
    mov qword ptr [rsp + 10h], rbx
    mov qword ptr [rsp + 18h], rsi
    push rdi
    .pushreg rdi
    sub rsp, 20h
    .allocstack 20h
    .endprolog
    call FixtureViewTarget
    mov rbx, qword ptr [rsp + 38h]
    mov rsi, qword ptr [rsp + 40h]
    add rsp, 20h
    pop rdi
    ret
FixtureViewFactory ENDP

FixtureModelGateCaller PROC FRAME
    sub rsp, 28h
    .allocstack 28h
    .endprolog
FixtureModelGateSite::
    call FixtureSingleInsertTarget
    add rsp, 28h
    ret
FixtureModelGateCaller ENDP
FixtureGuiGateCaller PROC FRAME
    sub rsp, 1a8h
    .allocstack 1a8h
    .endprolog
    movdqu xmm0, xmmword ptr [r9 + 0h]
    movdqu xmmword ptr [rsp + 100h], xmm0
    movdqu xmm0, xmmword ptr [r9 + 10h]
    movdqu xmmword ptr [rsp + 110h], xmm0
    movdqu xmm0, xmmword ptr [r9 + 20h]
    movdqu xmmword ptr [rsp + 120h], xmm0
    movdqu xmm0, xmmword ptr [r9 + 30h]
    movdqu xmmword ptr [rsp + 130h], xmm0
    movdqu xmm0, xmmword ptr [r9 + 40h]
    movdqu xmmword ptr [rsp + 140h], xmm0
    movdqu xmm0, xmmword ptr [r9 + 50h]
    movdqu xmmword ptr [rsp + 150h], xmm0
    movdqu xmm0, xmmword ptr [r9 + 60h]
    movdqu xmmword ptr [rsp + 160h], xmm0
    movdqu xmm0, xmmword ptr [r9 + 70h]
    movdqu xmmword ptr [rsp + 170h], xmm0
FixtureGuiGateSite::
    call FixtureGuiInsertTarget
    add rsp, 1a8h
    ret
FixtureGuiGateCaller ENDP
END
