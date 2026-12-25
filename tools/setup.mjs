import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

export function compileSetup(output,version){
 const cache=path.join(process.env.LOCALAPPDATA,'electron-builder','Cache','nsis-3.0.4.1');
 const compiler=process.env.QIYU_MAKENSIS||fs.readdirSync(cache).map(x=>path.join(cache,x,'makensis.exe')).find(x=>fs.existsSync(x));
 if(!compiler)throw Error('Set QIYU_MAKENSIS to the NSIS compiler');
 const dir=path.join(output,'win-unpacked');
 const packageFile='QiyuTerminal-'+version+'-Setup-x64.exe';
 const items=fs.readdirSync(dir,{recursive:true,withFileTypes:true});
 const files=[],folders=[];
 for(const item of items){
 const name=path.relative(dir,path.join(item.parentPath,item.name));
 if(item.isSymbolicLink()||name.includes('$')||name.includes('"')||name.startsWith('..'))throw Error('Invalid entry');
 (item.isDirectory()?folders:files).push(name);
 }
 const retired=JSON.parse(fs.readFileSync(path.resolve('tools/retired-modules.json'),'utf8'));
 for(const file of files)delete retired[file.split(path.sep).join('/')];
 fs.writeFileSync(path.join(output,'retired-modules.json'),JSON.stringify(retired));
 fs.copyFileSync('tools/retire-modules.cjs',path.join(output,'retire-modules.cjs'));
 const uninstall=files.map(x=>'Delete "$INSTDIR\\'+x+'"').concat(folders.sort((a,b)=>b.length-a.length).map(x=>'RMDir "$INSTDIR\\'+x+'"')).join('\n');
 const script=String.raw`Unicode true
!include "LogicLib.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
RequestExecutionLevel user
Name "Qiyu Terminal"
OutFile "${packageFile}"
SetCompressor /SOLID zlib
VIProductVersion "${version}.0"
VIAddVersionKey "ProductName" "Qiyu Terminal"
VIAddVersionKey "ProductVersion" "${version}"
VIAddVersionKey "FileDescription" "Qiyu Terminal Setup"
VIAddVersionKey "FileVersion" "${version}"
VIAddVersionKey "LegalCopyright" ""
Var Brand
InstallDir "$LOCALAPPDATA\Programs\QiyuTerminal"
Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
Function .onInit
 StrCpy $Brand "QiyuTerminal"
 ${'$'}{GetParameters} $0
 ClearErrors
 ${'$'}{GetOptions} $0 "/VALIDATION" $1
 IfErrors normal
 StrCpy $Brand "QiyuTerminal-Validation"
 normal:
 StrCmp $Brand "QiyuTerminal-Validation" 0 +2
 StrCpy $INSTDIR "$EXEDIR\QiyuTerminal-Validation"
 ${'$'}{IfNot} ${'$'}{RunningX64}
  SetErrorLevel 24
  Abort
 ${'$'}{EndIf}
FunctionEnd
Section
 IfFileExists "$INSTDIR\*.*" 0 ready
 IfFileExists "$INSTDIR\qiyu-install.marker" upgrade
 SetErrorLevel 25
 Abort
 upgrade:
 InitPluginsDir
 SetOutPath "$PLUGINSDIR"
 File "retire-modules.cjs"
 File "retired-modules.json"
 File /oname=qiyu-runtime.exe "win-unpacked\resources\runtime\node.exe"
 System::Call 'kernel32::SetEnvironmentVariable(t "NODE_OPTIONS", p 0)'
 System::Call 'kernel32::SetEnvironmentVariable(t "NODE_PATH", p 0)'
 ClearErrors
 ExecWait '"$PLUGINSDIR\qiyu-runtime.exe" "$PLUGINSDIR\retire-modules.cjs" "$INSTDIR" "$Brand"' $2
 IfErrors failed
 StrCmp $2 0 ready failed
 ready:
 ClearErrors
 SetOutPath "$INSTDIR"
 IfErrors 0 +3
 SetErrorLevel 27
 Abort
 ClearErrors
 File /r "win-unpacked\*.*"
 IfErrors failed
 WriteUninstaller "$INSTDIR\Uninstall.exe"
 FileOpen $0 "$INSTDIR\qiyu-install.marker" w
 FileWrite $0 "$Brand"
 FileClose $0
 IfErrors failed
 StrCmp $Brand "QiyuTerminal-Validation" 0 standard
 FileOpen $0 "$INSTDIR\qiyu-validation.version" w
 FileWrite $0 "${version}"
 FileClose $0
 IfErrors failed
 Goto success
 standard:
 CreateShortcut "$SMPROGRAMS\$Brand.lnk" "$INSTDIR\QiyuTerminal.exe"
 WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$Brand" "DisplayName" "$Brand"
 WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$Brand" "DisplayVersion" "${version}"
 WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$Brand" "InstallLocation" "$INSTDIR"
 WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$Brand" "UninstallString" '"$INSTDIR\Uninstall.exe"'
 IfErrors failed
 success:
 SetErrorLevel 0
 Goto done
 failed:
 SetErrorLevel 26
 Abort
 done:
SectionEnd
Section "Uninstall"
 IfFileExists "$INSTDIR\qiyu-install.marker" +2
 Abort
 FileOpen $0 "$INSTDIR\qiyu-install.marker" r
 FileRead $0 $Brand
 FileClose $0
 StrCmp $Brand "QiyuTerminal-Validation" correct
 StrCmp $Brand "QiyuTerminal" +2
 Abort
 ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$Brand" "InstallLocation"
 StrCmp $INSTDIR $1 correct
 Abort
 correct:
 ${uninstall}
 Delete "$INSTDIR\qiyu-validation.version"
 StrCmp $Brand "QiyuTerminal-Validation" +3
 Delete "$SMPROGRAMS\$Brand.lnk"
 DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$Brand"
 Delete "$INSTDIR\qiyu-install.marker"
 Delete "$INSTDIR\Uninstall.exe"
 RMDir "$INSTDIR"
SectionEnd`;
 fs.writeFileSync(path.join(output,'setup.nsi'),script);
 execFileSync(compiler,['/V2','/WX','setup.nsi'],{cwd:output,windowsHide:true,stdio:'inherit'});
 return path.join(output,packageFile);
}
